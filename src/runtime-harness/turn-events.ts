import type { JsonModel, ModelRequest } from "../ai/call-json";
import type { MemoryRecord, PlayerAction, WorldEvent } from "../contracts";
import { observedInteraction, stagePerceptions } from "../core/perception";
import { applyEffects, conditionsMatch } from "../core/rules";
import type { SqliteGameStore } from "../store/sqlite-store";
import type { StoryRepository } from "../story/repository";
import type { EventDefinition } from "../story/schema";
import {
  planDirectorCadence,
  planDirectorTurn,
  type CadenceReason,
  type DirectorCadenceInput,
  type DirectorInput,
} from "./director";
import type { TurnMetrics } from "./metrics";
import {
  applyMutations,
  blockedCharacterIds,
  cloneRun,
  compareIds,
  eventWitnesses,
  indexMatches,
  isDirectInteractionAction,
  type ProjectedWorld,
} from "./turn-world";

type EventEntry = StoryRepository["storyIndex"]["events"][number];

export function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : "UNKNOWN_ERROR";
}

export function measuredModel(
  model: JsonModel,
  metrics: TurnMetrics,
  characterId: string | undefined,
  markResponse: () => void,
): JsonModel {
  return async <T>(request: ModelRequest<T>): Promise<T> => {
    if (characterId !== undefined) {
      metrics.retrievedMemoryIdsByCharacter[characterId] = (
        request.input as { memories: MemoryRecord[] }
      ).memories.map(({ id }) => id);
    }
    const started = performance.now();
    const inputBytes = new TextEncoder().encode(
      JSON.stringify(request.input),
    ).byteLength;
    try {
      const response = await model(request);
      markResponse();
      return response;
    } catch (error) {
      if (errorCode(error) === "MODEL_OUTPUT_INVALID") markResponse();
      throw error;
    } finally {
      metrics.modelCalls.push({
        purpose: request.purpose,
        ...(characterId === undefined ? {} : { characterId }),
        inputBytes,
        durationMs: performance.now() - started,
      });
    }
  };
}

async function planDirectorWithMetrics(
  input: DirectorInput,
  model: JsonModel,
  metrics: TurnMetrics,
) {
  let responded = false;
  try {
    return await planDirectorTurn(
      input,
      measuredModel(model, metrics, undefined, () => {
        responded = true;
      }),
    );
  } catch (error) {
    if (responded) {
      metrics.rejectedProposals.push({
        source: "director",
        code: errorCode(error),
      });
    }
    throw error;
  }
}

async function planDirectorCadenceWithMetrics(
  input: DirectorCadenceInput,
  model: JsonModel,
  metrics: TurnMetrics,
) {
  let responded = false;
  try {
    return await planDirectorCadence(
      input,
      measuredModel(model, metrics, undefined, () => {
        responded = true;
      }),
    );
  } catch (error) {
    if (responded) {
      metrics.rejectedProposals.push({
        source: "director",
        code: errorCode(error),
      });
    }
    throw error;
  }
}

export async function eligibleEventDefinitions(
  story: StoryRepository,
  world: ProjectedWorld,
  entries: EventEntry[],
): Promise<Array<{ entry: EventEntry; definition: EventDefinition }>> {
  const eligible: Array<{ entry: EventEntry; definition: EventDefinition }> = [];
  for (const entry of [...entries].sort((left, right) =>
    compareIds(left.id, right.id),
  )) {
    if (
      (!entry.repeatable && world.discoveredEventIds.has(entry.id)) ||
      !indexMatches(entry, world.run, world.run.turn + 1)
    ) {
      continue;
    }
    const definition = await story.loadEvent(entry.id);
    if (conditionsMatch(world.run, definition.conditions, world.relationships)) {
      eligible.push({ entry, definition });
    }
  }
  return eligible;
}

function nextRandomUint32(world: ProjectedWorld): number {
  if (world.randomState.cursor >= 0xffff_ffff) {
    throw new Error("RANDOM_CURSOR_EXHAUSTED");
  }
  const draw =
    (Math.imul(world.randomState.seed, 1_664_525) +
      1_013_904_223 +
      Math.imul(world.randomState.cursor, 1_013_904_223)) >>>
    0;
  world.randomState.cursor += 1;
  return draw;
}

function randomChanceGate(
  seed: number,
  nextTurn: number,
  chancePercent: number,
): boolean {
  if (chancePercent >= 100) return true;
  const mixed =
    (Math.imul(seed ^ Math.imul(nextTurn, 0x9e37_79b1), 0x85eb_ca6b) >>> 0) %
    100;
  return mixed < chancePercent;
}

export async function planRandomEvent(
  story: StoryRepository,
  world: ProjectedWorld,
): Promise<EventDefinition | undefined> {
  const eligible: Array<{
    definition: EventDefinition;
    weight: number;
  }> = [];
  for (const entry of story.storyIndex.events) {
    const trigger = entry.trigger;
    if (
      trigger?.type !== "random" ||
      (!entry.repeatable && world.discoveredEventIds.has(entry.id)) ||
      !indexMatches(entry, world.run, world.run.turn + 1) ||
      !randomChanceGate(world.randomState.seed, world.run.turn + 1, trigger.chance ?? 100)
    ) {
      continue;
    }
    const definition = await story.loadEvent(entry.id);
    if (conditionsMatch(world.run, definition.conditions, world.relationships)) {
      eligible.push({
        definition,
        weight: trigger.weight,
      });
    }
  }
  if (eligible.length === 0) return undefined;

  const totalWeight = eligible.reduce(
    (total, { weight }) => total + BigInt(weight),
    0n,
  );
  const ticket =
    (BigInt(nextRandomUint32(world)) * totalWeight) / 0x1_0000_0000n;
  let boundary = 0n;
  for (const candidate of eligible) {
    boundary += BigInt(candidate.weight);
    if (ticket < boundary) return candidate.definition;
  }
  throw new Error("RANDOM_SELECTION_FAILED");
}

export async function planStoryEvents(
  story: StoryRepository,
  world: ProjectedWorld,
  oldPhaseId: string,
  model: JsonModel,
  metrics?: TurnMetrics,
): Promise<{
  definitions: EventDefinition[];
  awakenCharacterIds: string[];
}> {
  const phaseEntered = world.run.phaseId !== oldPhaseId;
  const recoveryIds = new Set(
    story.storyIndex.recoveryGoals.flatMap((goal) => [
      ...goal.recoveryEventIds,
      goal.alternateEventId,
    ]),
  );
  const blockedGoal = story.storyIndex.recoveryGoals.find(
    ({ blockedWhenFlag, alternateEventId }) =>
      world.run.flags[blockedWhenFlag] === true &&
      !world.discoveredEventIds.has(alternateEventId),
  );
  const triggerMatches = (entry: EventEntry): boolean =>
    entry.trigger === undefined ||
    (entry.trigger.type === "phase_entry" && phaseEntered) ||
    (entry.trigger.type === "stagnation" &&
      world.stagnationCount >= entry.trigger.afterTurns) ||
    (entry.trigger.type === "blocked_goal" &&
      entry.trigger.goalId === blockedGoal?.goalId);
  const genericEntries = story.storyIndex.events.filter(
    (entry) =>
      !recoveryIds.has(entry.id) &&
      entry.trigger?.type !== "random" &&
      entry.trigger?.type !== "blocked_goal" &&
      triggerMatches(entry),
  );
  const forced = await eligibleEventDefinitions(
    story,
    world,
    genericEntries.filter(({ forced }) => forced),
  );
  const selected: EventDefinition[] = forced.map(({ definition }) => definition);
  const awakenCharacterIds = new Set(
    forced.flatMap(({ definition }) => definition.actorIds),
  );

  if (blockedGoal) {
    const failedRecoveryCount = world.recoveryCounts[blockedGoal.goalId] ?? 0;
    const alternateEntry = story.storyIndex.events.find(
      ({ id }) => id === blockedGoal.alternateEventId,
    );
    const recoveryEntries = story.storyIndex.events.filter((entry) =>
      blockedGoal.recoveryEventIds.includes(entry.id),
    );
    const eligibleRecoveryCapacity = await eligibleEventDefinitions(
      story,
      world,
      recoveryEntries,
    );
    const eligibleRecovery = eligibleRecoveryCapacity.filter(({ entry }) =>
      triggerMatches(entry),
    );
    if (
      failedRecoveryCount >= blockedGoal.maxRecoveryAttempts ||
      eligibleRecoveryCapacity.length === 0
    ) {
      if (
        alternateEntry &&
        triggerMatches(alternateEntry) &&
        !world.discoveredEventIds.has(alternateEntry.id)
      ) {
        const alternate = await eligibleEventDefinitions(
          story,
          { ...world, discoveredEventIds: new Set() },
          [{ ...alternateEntry, repeatable: false }],
        );
        if (alternate[0]) {
          selected.push(alternate[0].definition);
          alternate[0].definition.actorIds.forEach((id) =>
            awakenCharacterIds.add(id),
          );
        }
      }
    } else if (eligibleRecovery.length > 0) {
      const directorInput: DirectorInput = {
        protagonist: story.manifest.protagonist,
        trigger: "blocked_goal",
        failedRecoveryCount,
        maxRecoveryAttempts: blockedGoal.maxRecoveryAttempts,
        eligibleEvents: eligibleRecovery.map(({ definition }) => ({
          id: definition.id,
          summary: definition.summary,
          actorIds: definition.actorIds,
        })),
        alternateEventId: blockedGoal.alternateEventId,
      };
      const plan = metrics
        ? await planDirectorWithMetrics(directorInput, model, metrics)
        : await planDirectorTurn(directorInput, model);
      if (plan.eventIds.length !== 1) {
        metrics?.rejectedProposals.push({
          source: "director",
          code: "INVALID_RECOVERY_PLAN",
        });
        throw new Error("INVALID_RECOVERY_PLAN");
      }
      const choice = eligibleRecovery.find(
        ({ definition }) => definition.id === plan.eventIds[0],
      );
      if (!choice) throw new Error("DIRECTOR_SELECTED_INELIGIBLE_EVENT");
      selected.push(choice.definition);
      plan.awakenCharacterIds.forEach((id) => awakenCharacterIds.add(id));
      world.recoveryCounts[blockedGoal.goalId] = failedRecoveryCount + 1;
    }
  } else {
    const trigger = phaseEntered
      ? "phase_entry"
      : genericEntries.some(
            ({ trigger }) =>
              trigger?.type === "stagnation" &&
              world.stagnationCount >= trigger.afterTurns,
          )
        ? "stalled"
        : "none";
    const choices = await eligibleEventDefinitions(
      story,
      world,
      genericEntries.filter(
        (entry) =>
          !entry.forced &&
          ((trigger === "phase_entry" &&
            entry.trigger?.type === "phase_entry") ||
            (trigger === "stalled" &&
              entry.trigger?.type === "stagnation")),
      ),
    );
    if (trigger !== "none" && choices.length > 0) {
      const directorInput: DirectorInput = {
        protagonist: story.manifest.protagonist,
        trigger,
        failedRecoveryCount: 0,
        maxRecoveryAttempts: 1,
        eligibleEvents: choices.map(({ definition }) => ({
          id: definition.id,
          summary: definition.summary,
          actorIds: definition.actorIds,
        })),
      };
      const plan = metrics
        ? await planDirectorWithMetrics(directorInput, model, metrics)
        : await planDirectorTurn(directorInput, model);
      for (const eventId of plan.eventIds) {
        const choice = choices.find(
          ({ definition }) => definition.id === eventId,
        );
        if (!choice) throw new Error("DIRECTOR_SELECTED_INELIGIBLE_EVENT");
        selected.push(choice.definition);
      }
      plan.awakenCharacterIds.forEach((id) => awakenCharacterIds.add(id));
    }
  }
  for (const goal of story.storyIndex.recoveryGoals) {
    if (world.run.flags[goal.blockedWhenFlag] !== true) {
      world.recoveryCounts[goal.goalId] = 0;
    }
  }
  return {
    definitions: selected,
    awakenCharacterIds: [...awakenCharacterIds].sort(compareIds),
  };
}

export function detectCadenceReason(
  story: StoryRepository,
  action: PlayerAction,
  oldLocationId: string,
  newLocationId: string,
  nextActionsSinceDirector: number,
): CadenceReason | undefined {
  const cadence = story.manifest.directorCadence;
  if (!cadence) return undefined;
  if (cadence.onLocationChange && newLocationId !== oldLocationId) {
    return "location_change";
  }
  const directInteraction = isDirectInteractionAction(action);
  if (cadence.onInteraction && directInteraction) {
    return "interaction";
  }
  if (cadence.onWait && action.type === "wait") {
    return "wait";
  }
  if (
    !directInteraction &&
    cadence.everyNActions !== undefined &&
    nextActionsSinceDirector >= cadence.everyNActions
  ) {
    return "action_interval";
  }
  return undefined;
}

export async function runDirectorCadence(input: {
  story: StoryRepository;
  store: SqliteGameStore;
  world: ProjectedWorld;
  action: PlayerAction;
  deterministicExploration: boolean;
  cadenceReason: CadenceReason | undefined;
  handledByScriptedNpc: boolean;
  nextActionsSinceDirector: number;
  nextTimeOfDay: string | undefined;
  worldLogEntry: {
    actionType: string;
    locationId: string;
    summary: string;
  };
  storyDefinitions: EventDefinition[];
  cadenceAwakenIds: Set<string>;
  narrative: string[];
  events: WorldEvent[];
  relocationEventIds: Set<string>;
  stagedPerceptions: MemoryRecord[];
  model: JsonModel;
  metrics?: TurnMetrics;
}): Promise<void> {
  const {
    story,
    store,
    world,
    action,
    cadenceReason,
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
    model,
    metrics,
  } = input;

  const hasActiveBlockedGoal = story.storyIndex.recoveryGoals.some(
    ({ blockedWhenFlag, alternateEventId }) =>
      world.run.flags[blockedWhenFlag] === true &&
      !world.discoveredEventIds.has(alternateEventId),
  );
  if (
    !cadenceReason ||
    hasActiveBlockedGoal ||
    handledByScriptedNpc ||
    world.run.endingId
  ) {
    world.actionsSinceDirector = nextActionsSinceDirector;
    return;
  }

  const runId = world.run.id;
  const nextTurn = world.run.turn + 1;
  const existingLog = store.listWorldLogSince(runId, world.lastDirectorLogSeq, 50, "desc").reverse();
  const latestSeq = store.latestWorldLogSeq(runId);
  const recentWorldLog = [
    ...existingLog.map(({ seq, turn, actionType, locationId, summary }) => ({
      seq,
      turn,
      actionType,
      locationId,
      summary,
    })),
    {
      seq: latestSeq + 1,
      turn: nextTurn,
      actionType: worldLogEntry.actionType,
      locationId: worldLogEntry.locationId,
      summary: worldLogEntry.summary,
    },
  ];
  const recoveryIds = new Set(
    story.storyIndex.recoveryGoals.flatMap((goal) => [
      ...goal.recoveryEventIds,
      goal.alternateEventId,
    ]),
  );
  const alreadySelected = new Set(storyDefinitions.map(({ id }) => id));
  const cadenceCandidateEntries = story.storyIndex.events.filter(
    (entry) =>
      !recoveryIds.has(entry.id) &&
      !entry.forced &&
      entry.trigger === undefined &&
      !alreadySelected.has(entry.id),
  );
  const cadenceChoices = await eligibleEventDefinitions(
    story,
    world,
    cadenceCandidateEntries,
  );
  const characterRoster = await Promise.all(
    story.characterIndex.characters.map(async (entry) => {
      const def = await story.loadCharacter(entry.id);
      const rel = world.relationships[entry.id];
      return {
        id: entry.id,
        name: def.name,
        mode: entry.mode ?? "ai",
        homeLocationId: entry.initialLocationId,
        currentLocationId:
          world.run.characterLocations[entry.id] ?? entry.initialLocationId,
        ...(rel ? { trust: rel.trust, suspicion: rel.suspicion } : {}),
      };
    }),
  );
  const remainingBeats = story.storyIndex.beats
    .filter((entry) => !world.completedBeatIds.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      phaseId: entry.phaseId,
      ...(entry.locationId ? { locationId: entry.locationId } : {}),
    }));
  const aiByLocation = new Map<string, string[]>();
  for (const char of characterRoster) {
    if (char.mode === "scripted") continue;
    const list = aiByLocation.get(char.currentLocationId) ?? [];
    list.push(char.id);
    aiByLocation.set(char.currentLocationId, list);
  }
  const coLocatedGroups = [...aiByLocation.entries()]
    .filter(([, ids]) => ids.length >= 2)
    .map(([locationId, ids]) => ({
      locationId,
      characterIds: [...ids].sort(compareIds),
    }))
    .sort((a, b) => compareIds(a.locationId, b.locationId));

  const allowAwaken = !input.deterministicExploration;
  const relocationBlocks = new Set(blockedCharacterIds(story, world.run));
  if ("characterId" in action) relocationBlocks.add(action.characterId);
  const cadenceInput: DirectorCadenceInput = {
    protagonist: story.manifest.protagonist,
    cadenceReason,
    allowAwaken,
    worldState: {
      turn: nextTurn,
      phaseId: world.run.phaseId,
      currentLocationId: world.run.currentLocationId,
      ...(nextTimeOfDay ? { timeOfDay: nextTimeOfDay } : {}),
      flags: { ...world.run.flags },
      completedBeatIds: [...world.completedBeatIds].sort(compareIds),
      confirmedLocationIds: [...world.confirmedLocationIds].sort(compareIds),
      playerInventoryIds: Object.entries(world.run.itemHolders)
        .filter(([, holder]) => holder.type === "player")
        .map(([id]) => id)
        .sort(compareIds),
      characterLocations: { ...world.run.characterLocations },
      characters: characterRoster,
      blockedCharacterIds: [...relocationBlocks].sort(compareIds),
      validLocations: story.worldIndex.locations.map(({ id, name }) => ({
        id,
        name,
      })),
      coLocatedGroups,
      progress: {
        totalBeats: story.storyIndex.beats.length,
        completedBeatIds: [...world.completedBeatIds].sort(compareIds),
        remainingBeats,
        endings: story.storyIndex.endings.map((ending) => ({
          id: ending.id,
          title: ending.title,
          requiresBeatIds: ending.requiresBeatIds,
        })),
        stagnationCount: world.stagnationCount,
        ...(nextTimeOfDay ? { timeOfDay: nextTimeOfDay } : {}),
      },
    },
    recentWorldLog,
    activeDirections: store.listActiveCharacterDirections(runId, nextTurn),
    directorNotes: world.directorNotes,
    eligibleEvents: cadenceChoices.map(({ definition }) => ({
      id: definition.id,
      summary: definition.summary,
      actorIds: definition.actorIds,
    })),
  };

  let directive: Awaited<ReturnType<typeof planDirectorCadence>> | undefined;
  try {
    directive = metrics
      ? await planDirectorCadenceWithMetrics(cadenceInput, model, metrics)
      : await planDirectorCadence(cadenceInput, model);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "MODEL_TIMEOUT" || message === "MODEL_REQUEST_FAILED") {
      // Optional cadence patrol degrades gracefully on transient upstream timeout/network failure
      world.actionsSinceDirector = nextActionsSinceDirector;
      return;
    }
    throw error;
  }

  for (const eventId of directive.eventIds) {
    const choice = cadenceChoices.find(
      ({ definition }) => definition.id === eventId,
    );
    if (!choice) throw new Error("DIRECTOR_SELECTED_INELIGIBLE_EVENT");
    storyDefinitions.push(choice.definition);
  }
  directive.awakenCharacterIds.forEach((id) => cadenceAwakenIds.add(id));
  for (const relocation of directive.relocations) {
    const from = world.run.characterLocations[relocation.characterId];
    if (!from) throw new Error("CHARACTER_NOT_FOUND");
    if (from === relocation.toLocationId) continue;
    const beforeRun = cloneRun(world.run);
    await story.loadLocation(from);
    await story.loadLocation(relocation.toLocationId);
    world.run.characterLocations[relocation.characterId] =
      relocation.toLocationId;
    const event: WorldEvent = {
      id: `${runId}:${nextTurn}:relocate:${relocation.characterId}`,
      type: "director.relocated",
      actorId: relocation.characterId,
      from,
      to: relocation.toLocationId,
    };
    events.push(event);
    relocationEventIds.add(event.id);
    stagedPerceptions.push(
      ...stagePerceptions(
        nextTurn,
        event,
        await eventWitnesses(story, beforeRun, event, world.run),
      ),
    );
  }
  for (const [index, interaction] of (directive.npcInteractions ?? []).entries()) {
    await story.loadLocation(interaction.locationId);
    const beforeRun = cloneRun(world.run);
    const event: WorldEvent = {
      id: `${runId}:${nextTurn}:npc_interaction:${index}`,
      type: "npc.interaction",
      kind: interaction.kind,
      actorIds: interaction.actorIds,
      locationId: interaction.locationId,
      summary: interaction.summary,
      ...(interaction.dialogue ? { dialogue: interaction.dialogue } : {}),
      ...(interaction.allowSecrets !== undefined
        ? { allowSecrets: interaction.allowSecrets }
        : {}),
      ...(interaction.eavesdropped !== undefined
        ? { eavesdropped: interaction.eavesdropped }
        : {}),
    };
    events.push(event);
    relocationEventIds.add(event.id);
    stagedPerceptions.push(
      ...stagePerceptions(
        nextTurn,
        event,
        await eventWitnesses(story, beforeRun, event, world.run),
      ),
    );
    if (world.run.currentLocationId === interaction.locationId) {
      const observed = observedInteraction(event);
      narrative.push(`【旁观】${observed.dialogue ?? observed.summary}`);
    }
  }
  for (const direction of directive.characterDirections) {
    world.stagedDirections.push({
      characterId: direction.characterId,
      objective: direction.objective,
      guidance: direction.guidance,
      issuedTurn: nextTurn,
      expiresAtTurn: nextTurn + direction.ttlTurns,
    });
  }
  world.directorNotes = directive.directorNotes;
  world.lastDirectorLogSeq = latestSeq + 1;
  world.actionsSinceDirector = 0;
}

export async function applySelectedStoryEvents(input: {
  story: StoryRepository;
  world: ProjectedWorld;
  storyDefinitions: EventDefinition[];
  seenMutations: Map<string, string>;
  narrative: string[];
  events: WorldEvent[];
  stagedPerceptions: MemoryRecord[];
}): Promise<void> {
  const {
    story,
    world,
    storyDefinitions,
    seenMutations,
    narrative,
    events,
    stagedPerceptions,
  } = input;
  const nextTurn = world.run.turn + 1;
  for (const definition of storyDefinitions) {
    const entry = story.storyIndex.events.find(({ id }) => id === definition.id);
    if (
      !entry ||
      !indexMatches(entry, world.run, nextTurn) ||
      (!entry.repeatable && world.discoveredEventIds.has(entry.id)) ||
      !conditionsMatch(world.run, definition.conditions, world.relationships)
    ) {
      throw new Error("EVENT_BECAME_INELIGIBLE");
    }
    const beforeRun = cloneRun(world.run);
    const movementCharacterIds = [
      ...new Set(
        definition.effects.flatMap((effect) =>
          effect.type === "move_character" ? [effect.characterId] : [],
        ),
      ),
    ];
    applyMutations(
      story,
      world,
      applyEffects(world.run, definition.effects),
      seenMutations,
    );
    world.discoveredEventIds.add(definition.id);
    narrative.push(...definition.narrative);
    const event: WorldEvent = {
      id: `${world.run.id}:${nextTurn}:story:${definition.id}`,
      type: "story.event",
      source: "event",
      eventId: definition.id,
      actorIds: definition.actorIds,
      locationId: entry.locationId ?? world.run.currentLocationId,
      summary: definition.summary,
      narrative: definition.narrative,
      ...(definition.image ? { image: definition.image } : {}),
    };
    events.push(event);
    stagedPerceptions.push(
      ...stagePerceptions(
        nextTurn,
        event,
        await eventWitnesses(
          story,
          beforeRun,
          event,
          world.run,
          movementCharacterIds,
        ),
      ),
    );
  }
}
