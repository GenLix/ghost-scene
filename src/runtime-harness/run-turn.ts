import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { JsonModel } from "../ai/call-json";
import type { MemoryRecord, PlayerAction, TurnResult } from "../contracts";
import { stagePerceptions } from "../core/perception";
import { applyAction, validateAction } from "../core/rules";
import {
  commitTurn,
  loadCommittedRequest,
  loadRun,
  previewCharacterInitialization,
  type TurnCommitProjection,
} from "../store/runs";
import { createSqliteStore } from "../store/sqlite-store";
import type { StoryRepository } from "../story/repository";
import type { TurnMetrics, TurnMetricsSink } from "./metrics";
import {
  retrieveTurnContext,
  turnMemoryTags,
} from "./retrieve";
import {
  applySelectedStoryEvents,
  detectCadenceReason,
  planRandomEvent,
  planStoryEvents,
  runDirectorCadence,
} from "./turn-events";
import { applyNpcDecisions, decideAffectedNpcs, loadNpc } from "./turn-npcs";
import {
  applyScheduledRelocations,
  exchangeMemoriesForInteraction,
  handleScriptedNpcTurn,
  spreadControlledGossip,
} from "./turn-social";
import {
  actionQueryText,
  allCharacterProjection,
  allItemProjection,
  applyEligibleBeats,
  applyItemUseOutcome,
  canonicalAction,
  compareIds,
  eventWitnesses,
  isDeterministicExplorationAction,
  isScriptedCharacter,
  progressState,
  projectPlayerAction,
  projectWorld,
  requireText,
  resolvePhoneSearch,
  ruleContext,
  summarizeWorldLogAction,
  timeOfDayForTurn,
  validateStoredStateJson,
} from "./turn-world";

export interface RunTurnInput {
  db: Database;
  story: StoryRepository;
  runId: string;
  requestId: string;
  expectedTurn: number;
  action: PlayerAction;
  model: JsonModel;
  metricsSink?: TurnMetricsSink;
}

// Single-process run lock for single-player execution.
const runQueues = new Map<string, Promise<void>>();

async function queued<T>(
  runId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = runQueues.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  runQueues.set(runId, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (runQueues.get(runId) === tail) runQueues.delete(runId);
  }
}

async function executeTurnCore(
  input: RunTurnInput,
  metrics?: TurnMetrics,
): Promise<TurnResult> {
  // 1. Validate run authority and player action
  const run = loadRun(input.db, input.runId);
  if (run.endingId) throw new Error("GAME_ALREADY_ENDED");
  if (
    run.storyId !== input.story.manifest.id ||
    run.storyVersion !== input.story.manifest.version
  ) {
    throw new Error("STORY_MISMATCH");
  }
  validateStoredStateJson(input.db, run.id);
  const action = canonicalAction(input.action);
  const context = await ruleContext(input.db, input.story, run, action);
  const validation = validateAction(context, action);
  if (!validation.ok) throw new Error(validation.code);

  // 2. Load lazy world slice, project authoritative state, and handle deterministic inspect feedback
  const slice = await retrieveTurnContext({
    db: input.db,
    story: input.story,
    runId: input.runId,
    action,
  });
  const world = projectWorld(input.db, run);
  const store = createSqliteStore(input.db);
  const oldLocationId = run.currentLocationId;
  const progressBefore = progressState(world);
  const oldPhaseId = run.phaseId;
  const previousTimeOfDay = timeOfDayForTurn(input.story, run.turn);
  const nextTimeOfDay = timeOfDayForTurn(input.story, run.turn + 1);
  const anchoredCharacterId =
    action.type === "talk" ||
    action.type === "phone.call" ||
    action.type === "phone.message" ||
    action.type === "item.communicate"
      ? action.characterId
      : undefined;

  const narrative: string[] = [];
  if (action.type === "inspect") {
    if (action.targetId === context.currentLocation.id) {
      narrative.push(context.currentLocation.description);
    } else if (context.presentCharacterIds.has(action.targetId)) {
      const inspectedCharacter = await input.story.loadCharacter(action.targetId);
      narrative.push(
        inspectedCharacter.publicDescription
          ? `${inspectedCharacter.name}：${inspectedCharacter.publicDescription}`
          : inspectedCharacter.name,
      );
    } else {
      const item = context.itemDefinitions.get(action.targetId);
      if (item) narrative.push(item.description);
    }
  }

  // 3. Apply deterministic root player action, scripted NPC rules, item outcomes, beats, and archive search
  const events = applyAction(context, action);
  projectPlayerAction(world, action);
  const stagedPerceptions: MemoryRecord[] = stagePerceptions(
    run.turn + 1,
    events[0]!,
    await eventWitnesses(input.story, world.run, events[0]!),
  );
  const seenMutations = new Map<string, string>();
  const scriptedSpeechEventIds = new Set<string>();
  const handledByScriptedNpc = await handleScriptedNpcTurn({
    story: input.story,
    world,
    anchoredCharacterId,
    narrative,
    events,
    stagedPerceptions,
    seenMutations,
    scriptedSpeechEventIds,
  });
  applyItemUseOutcome(
    input.story,
    world,
    context,
    action,
    narrative,
    seenMutations,
  );
  await applyEligibleBeats(
    input.story,
    world,
    narrative,
    seenMutations,
    events,
    stagedPerceptions,
  );
  await resolvePhoneSearch(input.story, world, action, context);
  world.stagnationCount = isDeepStrictEqual(progressBefore, progressState(world))
    ? world.stagnationCount + 1
    : 0;

  // 4. Advance deterministic character schedules when time period flips
  const relocationEventIds = new Set<string>();
  const periodChanged =
    nextTimeOfDay !== undefined &&
    previousTimeOfDay !== undefined &&
    nextTimeOfDay !== previousTimeOfDay;
  await applyScheduledRelocations({
    story: input.story,
    world,
    nextTimeOfDay,
    periodChanged,
    anchoredCharacterId,
    events,
    relocationEventIds,
    stagedPerceptions,
  });

  // 5. Plan random events, forced/recovery Director events, and optional cadence Director patrol
  const randomDefinition = await planRandomEvent(input.story, world);
  const director = await planStoryEvents(
    input.story,
    world,
    oldPhaseId,
    input.model,
    metrics,
  );
  const storyDefinitions = [
    ...(randomDefinition ? [randomDefinition] : []),
    ...director.definitions,
  ];
  const cadenceAwakenIds = new Set<string>(director.awakenCharacterIds);
  const worldLogEntry = summarizeWorldLogAction(
    action,
    world.run.currentLocationId,
    narrative,
  );
  const nextActionsSinceDirector = world.actionsSinceDirector + 1;
  const cadenceReason = detectCadenceReason(
    input.story,
    action,
    oldLocationId,
    world.run.currentLocationId,
    nextActionsSinceDirector,
  );
  const deterministicExploration =
    isDeterministicExplorationAction(action) ||
    (action.type === "use" && context.itemDefinitions.get(action.itemId)?.placement === "scene");
  await runDirectorCadence({
    story: input.story,
    store,
    world,
    action,
    cadenceReason,
    deterministicExploration,
    handledByScriptedNpc,
    nextActionsSinceDirector,
    nextTimeOfDay,
    worldLogEntry,
    storyDefinitions,
    cadenceAwakenIds,
    narrative,
    events,
    relocationEventIds,
    stagedPerceptions,
    model: input.model,
    metrics,
  });
  await applySelectedStoryEvents({
    story: input.story,
    world,
    storyDefinitions,
    seenMutations,
    narrative,
    events,
    stagedPerceptions,
  });

  // 6. Determine which AI NPCs actually wake this turn (zero AI on pure exploration & scripted turns)
  const rootEventId = events[0]!.id;
  const rootWitnesses = new Set(
    stagedPerceptions
      .filter(({ eventId }) => eventId === rootEventId)
      .map(({ characterId }) => characterId),
  );
  const perceivedCharacterIds = new Set(
    stagedPerceptions.map(({ characterId }) => characterId),
  );
  const actorInvolvingEventIds = new Set(
    events
      .filter(
        (event) =>
          event.id !== rootEventId &&
          !relocationEventIds.has(event.id) &&
          !scriptedSpeechEventIds.has(event.id) &&
          (event.type !== "story.event" || event.actorIds.length > 0),
      )
      .map(({ id }) => id),
  );
  const nonRootPerceivedCharacterIds = new Set(
    stagedPerceptions
      .filter(({ eventId }) => actorInvolvingEventIds.has(eventId))
      .map(({ characterId }) => characterId),
  );
  const affectedCharacterIds = new Set(
    [
      ...(deterministicExploration || handledByScriptedNpc
        ? [
            ...cadenceAwakenIds,
            ...storyDefinitions.flatMap(({ actorIds }) => actorIds),
            ...nonRootPerceivedCharacterIds,
          ]
        : action.type === "item.communicate"
          ? [
              action.characterId,
              ...cadenceAwakenIds,
              ...storyDefinitions.flatMap(({ actorIds }) => actorIds),
              ...nonRootPerceivedCharacterIds,
            ]
          : [
              ...slice.affectedCharacterIds.filter((id) =>
                perceivedCharacterIds.has(id),
              ),
              ...cadenceAwakenIds,
              ...storyDefinitions.flatMap(({ actorIds }) => actorIds),
              ...stagedPerceptions
                .filter(({ eventId }) => !relocationEventIds.has(eventId))
                .map(({ characterId }) => characterId),
            ]),
    ].filter((id) => !isScriptedCharacter(input.story, id)),
  );
  if (metrics) {
    metrics.affectedCharacterIds = [...affectedCharacterIds].sort(compareIds);
  }

  // 7. Load isolated AI NPC contexts, execute decisions, and stage resulting actions/speech/facts
  const memoryTags = turnMemoryTags(
    action,
    world.run.currentLocationId,
    world.run.phaseId,
    [...new Set([...slice.candidateBeatIds, ...world.completedBeatIds])],
    [
      ...new Set([
        ...slice.candidateEventIds,
        ...storyDefinitions.map(({ id }) => id),
      ]),
    ],
  );
  const queryText = actionQueryText(action);
  const npcs = await Promise.all(
    [...affectedCharacterIds]
      .sort(compareIds)
      .map((characterId) =>
        loadNpc(
          input.db,
          input.story,
          world,
          characterId,
          stagedPerceptions,
          rootWitnesses.has(characterId) ? { memoryTags, queryText } : undefined,
          characterId === anchoredCharacterId,
        ),
      ),
  );
  const decisions = await decideAffectedNpcs({
    story: input.story,
    store,
    world,
    npcs,
    action,
    rootWitnesses,
    nextTimeOfDay,
    model: input.model,
    metrics,
  });
  const { stagedMemories, entityLedgerUpdates } = await applyNpcDecisions({
    story: input.story,
    store,
    world,
    context,
    action,
    npcs,
    decisions,
    events,
    narrative,
    stagedPerceptions,
    metrics,
  });

  // 8. Atomically commit turn projection to SQLite
  const result: TurnResult = {
    turn: run.turn + 1,
    narrative,
    events,
  };
  const initializedIds = new Set(
    npcs
      .filter(({ needsInitialization }) => needsInitialization)
      .map(({ definition }) => definition.id),
  );
  const exchanges = events.flatMap((event) =>
    event.type === "npc.interaction" && event.kind === "memory_exchange"
      ? [event]
      : [],
  );
  // Off-screen actors can exchange their authored clues before their first AI turn.
  for (const id of new Set(exchanges.flatMap(({ actorIds }) => actorIds))) {
    if (initializedIds.has(id)) continue;
    const definition = await input.story.loadCharacter(id);
    const initial = previewCharacterInitialization(input.db, run.id, id, definition);
    if (!initial.initialized) {
      initializedIds.add(id);
      stagedMemories.push(...initial.memories);
    }
  }
  const projection: TurnCommitProjection = {
    currentLocationId: world.run.currentLocationId,
    phaseId: world.run.phaseId,
    ...(world.run.endingId === undefined
      ? {}
      : { endingId: world.run.endingId }),
    flags: world.run.flags,
    stagnationCount: world.stagnationCount,
    recoveryCounts: world.recoveryCounts,
    lastDirectorLogSeq: world.lastDirectorLogSeq,
    actionsSinceDirector: world.actionsSinceDirector,
    directorNotes: world.directorNotes,
    randomState: world.randomState,
    characters: allCharacterProjection(input.db, world, initializedIds),
    items: allItemProjection(input.db, world),
    discoveries: [
      ...[...world.confirmedLocationIds].map((id) => ({
        kind: "location" as const,
        id,
      })),
      ...[...world.completedBeatIds].map((id) => ({
        kind: "beat" as const,
        id,
      })),
      ...[...world.discoveredEventIds].map((id) => ({
        kind: "event" as const,
        id,
      })),
      ...[...world.discoveredPageIds].map((id) => ({
        kind: "page" as const,
        id,
      })),
    ],
    memories: stagedMemories,
    worldLogEntry,
    ...(world.stagedDirections.length > 0
      ? { characterDirections: world.stagedDirections }
      : {}),
    ...(entityLedgerUpdates.length > 0 ? { entityLedgerUpdates } : {}),
  };

  // Keep all writes in the same transaction, with no model or file I/O under the lock.
  const committed = input.db.transaction(() => {
    const replay = loadCommittedRequest(input.db, run.id, input.requestId);
    if (replay) return replay;
    const saved = commitTurn(
      input.db, run.id, input.requestId, run.turn, result, projection, input.story,
    );
    for (const event of exchanges) {
      stagedMemories.push(...exchangeMemoriesForInteraction(
        input.db, input.story, run.id, result.turn, event, stagedPerceptions,
      ));
    }
    if (periodChanged || cadenceReason !== undefined) {
      stagedMemories.push(...spreadControlledGossip(input.db, input.story, world, result.turn));
    }
    const compactedCharacters = new Set(
      [
        ...npcs.map(({ definition }) => definition.id),
        ...stagedMemories.map(({ characterId }) => characterId),
      ].filter((id) => !isScriptedCharacter(input.story, id)),
    );
    for (const characterId of compactedCharacters) {
      store.compactCharacterMemories(run.id, characterId, run.turn + 1);
    }
    return saved;
  }).immediate();
  if (metrics) {
    const memoryIdsByCharacter: Record<string, string[]> = {};
    for (const memory of stagedMemories) {
      (memoryIdsByCharacter[memory.characterId] ??= []).push(memory.id);
    }
    metrics.memoryIdsByCharacter = memoryIdsByCharacter;
  }
  return committed;
}

async function emitMetrics(
  sink: TurnMetricsSink | undefined,
  metrics: TurnMetrics,
): Promise<void> {
  if (!sink) return;
  try {
    await sink(metrics);
  } catch {
    // Optional observations never participate in game authority.
  }
}

async function executeTurn(input: RunTurnInput): Promise<TurnResult> {
  const existing = loadCommittedRequest(input.db, input.runId, input.requestId);
  if (existing) return existing;
  if (!Number.isInteger(input.expectedTurn) || input.expectedTurn < 0) {
    throw new Error("INVALID_EXPECTED_TURN");
  }
  if (loadRun(input.db, input.runId).turn !== input.expectedTurn) {
    throw new Error("TURN_CONFLICT");
  }
  if (!input.metricsSink) return executeTurnCore(input);

  const started = performance.now();
  const metrics: TurnMetrics = {
    affectedCharacterIds: [],
    memoryIdsByCharacter: {},
    retrievedMemoryIdsByCharacter: {},
    storyChunksRead: [],
    modelCalls: [],
    rejectedProposals: [],
    totalDurationMs: 0,
  };
  const captured = await input.story.captureReads(async () => {
    try {
      return {
        ok: true as const,
        value: await executeTurnCore(input, metrics),
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  });
  metrics.storyChunksRead = captured.reads;
  metrics.totalDurationMs = performance.now() - started;
  await emitMetrics(input.metricsSink, metrics);
  if (!captured.value.ok) throw captured.value.error;
  return captured.value.value;
}

export async function runTurn(input: RunTurnInput): Promise<TurnResult> {
  requireText(input.runId, "RUN_ID_REQUIRED");
  requireText(input.requestId, "REQUEST_ID_REQUIRED");
  const committed = loadCommittedRequest(input.db, input.runId, input.requestId);
  if (committed) return committed;
  return queued(input.runId, () => executeTurn(input));
}
