import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { JsonModel, ModelRequest } from "../ai/call-json";
import type {
  CharacterDirection,
  EntityLedgerEntry,
  MemoryRecord,
  PlayerAction,
  RunSnapshot,
  StateMutation,
  TurnResult,
  WorldEvent,
} from "../contracts";
import {
  applyAction,
  applyEffects,
  applyNpcAction,
  conditionsMatch,
  type RuleContext,
  validateAction,
  validateNpcAction,
} from "../core/rules";
import {
  retrieveMemories,
  stagePerceptions,
  type PerceptionWitness,
} from "../core/perception";
import type { StoryRepository } from "../story/repository";
import type {
  CharacterDefinition,
  EventDefinition,
  LocationDefinition,
} from "../story/schema";
import {
  commitTurn,
  loadCommittedRequest,
  loadRun,
  loadRunEngineState,
  loadRunRandomState,
  previewCharacterInitialization,
  type TurnCommitProjection,
} from "../store/runs";
import { createSqliteStore } from "../store/sqlite-store";
import {
  planDirectorCadence,
  planDirectorTurn,
  type CadenceReason,
  type DirectorCadenceInput,
  type DirectorInput,
} from "./director";
import type { TurnMetrics, TurnMetricsSink } from "./metrics";
import { decideNpc } from "./npc";
import type { NpcInput } from "./npc";
import {
  retrieveWorldSlice,
  turnMemoryTags,
  type WorldSlice,
} from "./retrieve";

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

interface ProjectedWorld {
  run: RunSnapshot;
  confirmedLocationIds: Set<string>;
  completedBeatIds: Set<string>;
  discoveredEventIds: Set<string>;
  discoveredPageIds: Set<string>;
  stagnationCount: number;
  recoveryCounts: Record<string, number>;
  lastDirectorLogSeq: number;
  actionsSinceDirector: number;
  directorNotes: string;
  stagedDirections: CharacterDirection[];
  randomState: { seed: number; cursor: number };
}

// ponytail: single-process run lock; replace with a database lease only if the engine runs in multiple processes.
const runQueues = new Map<string, Promise<void>>();
const MAX_RAW_SEARCH_CODE_POINTS = 1_024;
const MAX_RAW_SEARCH_BYTES = 4_096;

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : "UNKNOWN_ERROR";
}

function measuredModel(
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

async function decideNpcWithMetrics(
  input: NpcInput,
  model: JsonModel,
  metrics: TurnMetrics,
) {
  let responded = false;
  try {
    return await decideNpc(
      input,
      measuredModel(model, metrics, input.character.id, () => {
        responded = true;
      }),
    );
  } catch (error) {
    if (responded) {
      metrics.rejectedProposals.push({
        source: "npc",
        code: errorCode(error),
      });
    }
    throw error;
  }
}

function requireText(value: string, code: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(code);
  }
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseStateJson(value: string, code: string): Record<string, string | number | boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(code);
  }
  if (
    parsed === null ||
    Array.isArray(parsed) ||
    typeof parsed !== "object" ||
    Object.values(parsed).some(
      (entry) =>
        typeof entry !== "string" &&
        typeof entry !== "number" &&
        typeof entry !== "boolean",
    )
  ) {
    throw new Error(code);
  }
  return parsed as Record<string, string | number | boolean>;
}

function validateStoredStateJson(db: Database, runId: string): void {
  for (const { state_json } of db
    .query<{ state_json: string }, [string]>(
      "SELECT state_json FROM characters WHERE run_id = ?",
    )
    .all(runId)) {
    parseStateJson(state_json, "INVALID_CHARACTER_STATE");
  }
  for (const { state_json } of db
    .query<{ state_json: string }, [string]>(
      "SELECT state_json FROM items WHERE run_id = ?",
    )
    .all(runId)) {
    parseStateJson(state_json, "INVALID_ITEM_STATE");
  }
}

async function queued<T>(runId: string, operation: () => Promise<T>): Promise<T> {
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

function cloneRun(run: RunSnapshot): RunSnapshot {
  return {
    ...run,
    flags: { ...run.flags },
    characterLocations: { ...run.characterLocations },
    itemHolders: Object.fromEntries(
      Object.entries(run.itemHolders).map(([id, holder]) => [
        id,
        { ...holder },
      ]),
    ),
  };
}

function discoveries(
  db: Database,
  runId: string,
  kind: "location" | "beat" | "event" | "page",
): Set<string> {
  return new Set(
    db
      .query<{ discovery_id: string }, [string, string]>(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = ?",
      )
      .all(runId, kind)
      .map(({ discovery_id }) => discovery_id),
  );
}

function projectWorld(db: Database, run: RunSnapshot): ProjectedWorld {
  const engine = loadRunEngineState(db, run.id);
  return {
    run: cloneRun(run),
    confirmedLocationIds: discoveries(db, run.id, "location"),
    completedBeatIds: discoveries(db, run.id, "beat"),
    discoveredEventIds: discoveries(db, run.id, "event"),
    discoveredPageIds: discoveries(db, run.id, "page"),
    stagnationCount: engine.stagnationCount,
    recoveryCounts: { ...engine.recoveryCounts },
    lastDirectorLogSeq: engine.lastDirectorLogSeq,
    actionsSinceDirector: engine.actionsSinceDirector,
    directorNotes: engine.directorNotes,
    stagedDirections: [],
    randomState: { ...loadRunRandomState(db, run.id) },
  };
}

async function ruleContext(
  db: Database,
  story: StoryRepository,
  run: RunSnapshot,
  action: PlayerAction,
): Promise<RuleContext> {
  const currentLocation = await story.loadLocation(run.currentLocationId);
  const inventoryItemIds = new Set<string>();
  const visibleItemIds = new Set<string>();
  for (const [itemId, holder] of Object.entries(run.itemHolders)) {
    if (holder.type === "player") inventoryItemIds.add(itemId);
    if (
      holder.type === "location" &&
      holder.id === run.currentLocationId
    ) {
      visibleItemIds.add(itemId);
    }
  }
  const needsItemDefinitions =
    action.type === "take" ||
    action.type === "drop" ||
    action.type === "use" ||
    action.type === "item.search" ||
    action.type === "item.communicate" ||
    (action.type === "inspect" &&
      (inventoryItemIds.has(action.targetId) ||
        visibleItemIds.has(action.targetId)));
  const itemDefinitions = new Map(
    (needsItemDefinitions ? await story.loadItems() : []).map((item) => [
      item.id,
      item,
    ]),
  );
  const presentCharacterIds = new Set(
    Object.entries(run.characterLocations)
      .filter(
        ([characterId, locationId]) =>
          locationId === run.currentLocationId &&
          currentLocation.visibleCharacterIds.includes(characterId),
      )
      .map(([characterId]) => characterId),
  );
  const confirmedLocationIds = discoveries(db, run.id, "location");
  const inventoryEnabled = story.manifest.capabilities.inventory;
  if (
    !action.type.startsWith("phone.") ||
    !story.manifest.capabilities.phone?.enabled
  ) {
    return {
      run,
      currentLocation,
      confirmedLocationIds,
      presentCharacterIds,
      inventoryEnabled,
      inventoryItemIds,
      visibleItemIds,
      itemDefinitions,
    };
  }
  const phoneIndex = await story.loadPhoneIndex();
  return {
    run,
    currentLocation,
    confirmedLocationIds,
    presentCharacterIds,
    inventoryEnabled,
    inventoryItemIds,
    visibleItemIds,
    itemDefinitions,
    phone: {
      browser: phoneIndex.browser,
      callableCharacterIds: new Set(
        phoneIndex.contacts.filter(({ callable }) => callable).map(({ id }) => id),
      ),
      messageableCharacterIds: new Set(
        phoneIndex.contacts.filter(({ messageable }) => messageable).map(({ id }) => id),
      ),
    },
  };
}

function projectPlayerAction(world: ProjectedWorld, action: PlayerAction): void {
  if (action.type === "move") world.run.currentLocationId = action.to;
  if (action.type === "take") {
    world.run.itemHolders[action.itemId] = { type: "player", id: "player" };
  }
  if (action.type === "drop") {
    world.run.itemHolders[action.itemId] = {
      type: "location",
      id: world.run.currentLocationId,
    };
  }
}

function progressState(world: ProjectedWorld): unknown {
  return {
    currentLocationId: world.run.currentLocationId,
    phaseId: world.run.phaseId,
    endingId: world.run.endingId,
    flags: { ...world.run.flags },
    characterLocations: { ...world.run.characterLocations },
    itemHolders: structuredClone(world.run.itemHolders),
    confirmedLocationIds: [...world.confirmedLocationIds].sort(compareIds),
    completedBeatIds: [...world.completedBeatIds].sort(compareIds),
    discoveredPageIds: [...world.discoveredPageIds].sort(compareIds),
  };
}

function isScriptedCharacter(
  story: StoryRepository,
  characterId: string,
): boolean {
  return (
    story.characterIndex.characters.find(({ id }) => id === characterId)
      ?.mode === "scripted"
  );
}

function timeOfDayForTurn(
  story: StoryRepository,
  turn: number,
): string | undefined {
  const cycle = story.manifest.timeCycle;
  if (!cycle) return undefined;
  return cycle.periods[
    Math.floor(turn / cycle.turnsPerPeriod) % cycle.periods.length
  ];
}

function loadPlayerRelationships(
  db: Database,
  runId: string,
): Record<string, { trust: number; suspicion: number; stance: string }> {
  const rows = db
    .query<
      { character_id: string; trust: number; suspicion: number; stance: string },
      [string]
    >(
      "SELECT character_id, trust, suspicion, stance FROM entity_ledger WHERE run_id = ? AND entity_id = 'player'",
    )
    .all(runId);
  return Object.fromEntries(
    rows.map((row) => [
      row.character_id,
      { trust: row.trust, suspicion: row.suspicion, stance: row.stance },
    ]),
  );
}

function deriveStance(trust: number, suspicion: number): string {
  if (trust >= 4 && suspicion <= 2) return "trusting";
  if (suspicion >= 5) return "suspicious";
  if (trust <= -3) return "hostile";
  if (trust >= 1) return "friendly";
  return "neutral";
}

function spreadControlledGossip(
  db: Database,
  story: StoryRepository,
  world: ProjectedWorld,
  turn: number,
): void {
  const aiByLocation = new Map<string, string[]>();
  for (const [characterId, locationId] of Object.entries(
    world.run.characterLocations,
  )) {
    if (isScriptedCharacter(story, characterId)) continue;
    const list = aiByLocation.get(locationId) ?? [];
    list.push(characterId);
    aiByLocation.set(locationId, list);
  }
  const store = createSqliteStore(db);
  for (const [locationId, residents] of aiByLocation.entries()) {
    if (residents.length < 2) continue;
    const sorted = [...residents].sort(compareIds);
    for (const speakerId of sorted) {
      for (const listenerId of sorted) {
        if (listenerId === speakerId) continue;
        const candidate = db
          .query<
            { id: string; summary: string },
            [string, string, string, string, string]
          >(
            `SELECT m.id, m.summary
             FROM memories m
             WHERE m.run_id = ? AND m.character_id = ?
               AND m.archived = 0
               AND m.kind IN ('experienced', 'witnessed')
               AND m.importance >= 70
               AND m.event_id NOT LIKE 'gossip:%'
               AND NOT EXISTS (
                 SELECT 1 FROM memory_tags t
                 WHERE t.memory_id = m.id AND t.tag = 'secret'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM memories l
                 WHERE l.run_id = m.run_id AND l.character_id = ?
                   AND (
                     l.event_id = m.event_id
                     OR l.event_id = ('gossip:' || m.id || ':to:' || ?)
                   )
               )
             ORDER BY
               CASE WHEN m.location_id != ? THEN 1 ELSE 0 END DESC,
               m.importance DESC,
               m.turn DESC
             LIMIT 1`,
          )
          .get(world.run.id, speakerId, listenerId, listenerId, locationId);
        if (!candidate) continue;
        const gossipEventId = `gossip:${candidate.id}:to:${listenerId}`;
        store.insertMemories(world.run.id, [
          {
            id: `gossip:${world.run.id}:${speakerId}:${listenerId}:${candidate.id}`,
            characterId: listenerId,
            eventId: gossipEventId,
            kind: "hearsay",
            sourceCharacterId: speakerId,
            turn,
            locationId,
            summary: `听闻（来自 ${speakerId}）：${candidate.summary.slice(0, 180)}`,
            importance: 55,
            credibility: 60,
            tags: ["gossip", speakerId, locationId],
          },
        ]);
      }
    }
  }
}

function applyItemUseOutcome(
  story: StoryRepository,
  world: ProjectedWorld,
  context: RuleContext,
  action: PlayerAction,
  narrative: string[],
  seenMutations: Map<string, string>,
  relationships?: Record<string, { trust: number; suspicion: number }>,
): void {
  if (action.type !== "use") return;
  const item = context.itemDefinitions.get(action.itemId);
  if (!item) throw new Error("ITEM_NOT_FOUND");
  const matching = item.useOutcomes.filter(
    (outcome) =>
      outcome.targetId === action.targetId &&
      conditionsMatch(world.run, outcome.conditions, relationships),
  );
  if (matching.length > 1) throw new Error("AMBIGUOUS_ITEM_USE_OUTCOME");
  const outcome = matching[0];
  if (!outcome) return;
  applyMutations(
    story,
    world,
    applyEffects(world.run, outcome.effects),
    seenMutations,
  );
  narrative.push(...outcome.narrative);
}

function indexMatches(
  entry: {
    phaseId: string;
    locationId?: string;
    requiredFlags: string[];
    minTurn?: number;
    maxTurn?: number;
  },
  run: RunSnapshot,
  nextTurn: number,
): boolean {
  return (
    entry.phaseId === run.phaseId &&
    (entry.locationId === undefined ||
      entry.locationId === run.currentLocationId) &&
    entry.requiredFlags.every((id) => run.flags[id] === true) &&
    (entry.minTurn === undefined || nextTurn >= entry.minTurn) &&
    (entry.maxTurn === undefined || nextTurn <= entry.maxTurn)
  );
}

function applyMutations(
  story: StoryRepository,
  world: ProjectedWorld,
  mutations: StateMutation[],
  seen: Map<string, string>,
): void {
  for (const mutation of mutations) {
    const key =
      mutation.type === "set_flag"
        ? `flag:${mutation.id}`
        : mutation.type === "move_character"
          ? `character:${mutation.characterId}`
          : mutation.type === "transfer_item"
            ? `item:${mutation.itemId}`
            : mutation.type === "reveal_location"
              ? `location:${mutation.locationId}`
              : mutation.type;
    const value = JSON.stringify(mutation);
    const prior = seen.get(key);
    if (prior !== undefined && prior !== value) {
      throw new Error("CONFLICTING_STATE_MUTATIONS");
    }
    seen.set(key, value);
    switch (mutation.type) {
      case "set_flag":
        world.run.flags[mutation.id] = mutation.value;
        break;
      case "move_character":
        if (!Object.hasOwn(world.run.characterLocations, mutation.characterId)) {
          throw new Error("CHARACTER_NOT_FOUND");
        }
        if (
          !story.worldIndex.locations.some(({ id }) => id === mutation.locationId)
        ) {
          throw new Error("UNKNOWN_LOCATION");
        }
        world.run.characterLocations[mutation.characterId] = mutation.locationId;
        break;
      case "transfer_item":
        if (!Object.hasOwn(world.run.itemHolders, mutation.itemId)) {
          throw new Error("ITEM_NOT_FOUND");
        }
        if (
          mutation.to.type === "location" &&
          !story.worldIndex.locations.some(({ id }) => id === mutation.to.id)
        ) {
          throw new Error("UNKNOWN_LOCATION");
        }
        if (
          mutation.to.type === "character" &&
          !Object.hasOwn(world.run.characterLocations, mutation.to.id)
        ) {
          throw new Error("CHARACTER_NOT_FOUND");
        }
        if (mutation.to.type === "player" && mutation.to.id !== "player") {
          throw new Error("INVALID_ITEM_HOLDER");
        }
        world.run.itemHolders[mutation.itemId] = { ...mutation.to };
        break;
      case "reveal_location":
        if (
          !story.worldIndex.locations.some(({ id }) => id === mutation.locationId)
        ) {
          throw new Error("UNKNOWN_LOCATION");
        }
        world.confirmedLocationIds.add(mutation.locationId);
        break;
      case "advance_phase":
        if (!story.storyIndex.phases.some(({ id }) => id === mutation.phaseId)) {
          throw new Error("UNKNOWN_PHASE");
        }
        world.run.phaseId = mutation.phaseId;
        break;
      case "reach_ending":
        const ending = story.storyIndex.endings.find(
          ({ id }) => id === mutation.endingId,
        );
        if (!ending) {
          throw new Error("UNKNOWN_ENDING");
        }
        if (
          !ending.requiresBeatIds.every((id) =>
            world.completedBeatIds.has(id),
          )
        ) {
          throw new Error("ENDING_REQUIREMENTS_NOT_MET");
        }
        world.run.endingId = mutation.endingId;
        break;
    }
  }
}

async function applyEligibleBeats(
  story: StoryRepository,
  world: ProjectedWorld,
  narrative: string[],
  seenMutations: Map<string, string>,
  events: WorldEvent[],
  stagedPerceptions: MemoryRecord[],
  relationships?: Record<string, { trust: number; suspicion: number }>,
): Promise<void> {
  while (true) {
    const eligible = story.storyIndex.beats
      .filter(
        (entry) =>
          !world.completedBeatIds.has(entry.id) &&
          indexMatches(entry, world.run, world.run.turn + 1) &&
          entry.requiresBeatIds.every((id) => world.completedBeatIds.has(id)),
      )
      .sort((left, right) => compareIds(left.id, right.id));
    let selected:
      | {
          entry: (typeof story.storyIndex.beats)[number];
          beat: Awaited<ReturnType<StoryRepository["loadBeat"]>>;
        }
      | undefined;
    for (const entry of eligible) {
      const beat = await story.loadBeat(entry.id);
      if (!conditionsMatch(world.run, beat.conditions, relationships)) continue;
      selected = { entry, beat };
      break;
    }
    if (!selected) return;
    const beforeRun = cloneRun(world.run);
    const actorIds = [
      ...new Set(
        selected.beat.effects.flatMap((effect) =>
          effect.type === "move_character" ? [effect.characterId] : [],
        ),
      ),
    ];
    world.completedBeatIds.add(selected.entry.id);
    applyMutations(
      story,
      world,
      applyEffects(world.run, selected.beat.effects),
      seenMutations,
    );
    narrative.push(...selected.beat.narrative);
    const locationId =
      selected.entry.locationId ?? world.run.currentLocationId;
    const event: WorldEvent = {
      id: `${world.run.id}:${world.run.turn + 1}:beat:${selected.entry.id}`,
      type: "story.event",
      source: "beat",
      eventId: selected.entry.id,
      actorIds,
      locationId,
      summary: selected.beat.narrative[0] ?? selected.beat.id,
      narrative: selected.beat.narrative,
      ...(selected.beat.image ? { image: selected.beat.image } : {}),
    };
    events.push(event);
    stagedPerceptions.push(
      ...stagePerceptions(
        world.run.turn + 1,
        event,
        await eventWitnesses(story, beforeRun, event, world.run, actorIds),
      ),
    );
  }
}

function normalizeSearchQuery(query: string): string {
  if (
    query.length > MAX_RAW_SEARCH_BYTES ||
    [...query].length > MAX_RAW_SEARCH_CODE_POINTS ||
    new TextEncoder().encode(query).byteLength > MAX_RAW_SEARCH_BYTES
  ) {
    throw new Error("SEARCH_QUERY_TOO_LONG");
  }
  const normalized = query.normalize("NFKC").trim().toLocaleLowerCase("zh-CN");
  if ([...normalized].length > 64) throw new Error("SEARCH_QUERY_TOO_LONG");
  if (normalized.length === 0) throw new Error("EMPTY_SEARCH_QUERY");
  return normalized;
}

function canonicalAction(action: PlayerAction): PlayerAction {
  if (action.type === "phone.search") {
    return { type: "phone.search", query: normalizeSearchQuery(action.query) };
  }
  if (action.type === "item.search") {
    return {
      type: "item.search",
      itemId: action.itemId,
      query: normalizeSearchQuery(action.query),
    };
  }
  return action;
}

async function resolvePhoneSearch(
  story: StoryRepository,
  world: ProjectedWorld,
  action: PlayerAction,
  context: RuleContext,
): Promise<void> {
  if (action.type === "phone.search") {
    const query = action.query;
    const index = await story.loadPhoneIndex();
    for (const page of index.pages) {
      if (!conditionsMatch(world.run, page.conditions)) continue;
      const matches = page.keywords.some((keyword) => {
        const normalizedKeyword = keyword
          .normalize("NFKC")
          .trim()
          .toLocaleLowerCase("zh-CN");
        return normalizedKeyword.length > 0 && query.includes(normalizedKeyword);
      });
      if (matches) world.discoveredPageIds.add(page.id);
    }
    return;
  }
  if (action.type === "item.search") {
    const query = action.query;
    const item = context.itemDefinitions.get(action.itemId);
    const pages = item?.capabilities?.archive?.pages ?? [];
    for (const page of pages) {
      if (!conditionsMatch(world.run, page.conditions)) continue;
      const matches = page.keywords.some((keyword) => {
        const normalizedKeyword = keyword
          .normalize("NFKC")
          .trim()
          .toLocaleLowerCase("zh-CN");
        return normalizedKeyword.length > 0 && query.includes(normalizedKeyword);
      });
      if (matches) world.discoveredPageIds.add(page.id);
    }
  }
}

type EventEntry = StoryRepository["storyIndex"]["events"][number];

async function eligibleEventDefinitions(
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
    if (conditionsMatch(world.run, definition.conditions)) {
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

async function planRandomEvent(
  story: StoryRepository,
  world: ProjectedWorld,
): Promise<EventDefinition | undefined> {
  const eligible: Array<{
    definition: EventDefinition;
    weight: number;
    chance: number;
  }> = [];
  for (const entry of story.storyIndex.events) {
    const trigger = entry.trigger;
    if (
      trigger?.type !== "random" ||
      (!entry.repeatable && world.discoveredEventIds.has(entry.id)) ||
      !indexMatches(entry, world.run, world.run.turn + 1)
    ) {
      continue;
    }
    const definition = await story.loadEvent(entry.id);
    if (conditionsMatch(world.run, definition.conditions)) {
      eligible.push({
        definition,
        weight: trigger.weight,
        chance: trigger.chance ?? 100,
      });
    }
  }
  if (eligible.length === 0) return undefined;

  const maxChance = eligible.reduce((max, item) => Math.max(max, item.chance), 0);
  if (!randomChanceGate(world.randomState.seed, world.run.turn + 1, maxChance)) {
    return undefined;
  }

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

async function planStoryEvents(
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

async function visibleWitnesses(
  story: StoryRepository,
  run: RunSnapshot,
  locationId: string,
): Promise<PerceptionWitness[]> {
  const location = await story.loadLocation(locationId);
  const visible = new Set(location.visibleCharacterIds);
  return Object.entries(run.characterLocations)
    .filter(
      ([characterId, characterLocationId]) =>
        characterLocationId === locationId && visible.has(characterId),
    )
    .map(([characterId]) => ({ characterId, locationId }));
}

async function eventWitnesses(
  story: StoryRepository,
  beforeRun: RunSnapshot,
  event: WorldEvent,
  afterRun: RunSnapshot = beforeRun,
  movementCharacterIds: string[] = [],
): Promise<PerceptionWitness[]> {
  const filterAi = (witnesses: PerceptionWitness[]): PerceptionWitness[] =>
    witnesses.filter(
      ({ characterId }) => !isScriptedCharacter(story, characterId),
    );
  const run = afterRun;
  if (event.type === "phone.used" || event.type === "item.device_used") {
    return filterAi(
      event.action === "search"
        ? []
        : Object.hasOwn(run.characterLocations, event.target)
          ? [{ characterId: event.target, locationId: run.characterLocations[event.target]! }]
          : [],
    );
  }
  if (event.type === "player.moved") {
    return filterAi([
      ...(await visibleWitnesses(story, run, event.from)),
      ...(await visibleWitnesses(story, run, event.to)),
    ]);
  }
  if (event.type === "player.spoke") {
    const witnessed = new Map(
      (await visibleWitnesses(story, run, run.currentLocationId)).map(
        (witness) => [witness.characterId, witness],
      ),
    );
    const targetLocation = run.characterLocations[event.characterId];
    if (!targetLocation) throw new Error("CHARACTER_NOT_FOUND");
    witnessed.set(event.characterId, {
      characterId: event.characterId,
      locationId: targetLocation,
    });
    return filterAi([...witnessed.values()]);
  }
  if (event.type === "story.event") {
    const witnessed = new Map<string, PerceptionWitness>();
    const mergeVisible = async (
      snapshot: RunSnapshot,
      locationId: string,
    ): Promise<void> => {
      for (const witness of await visibleWitnesses(story, snapshot, locationId)) {
        witnessed.set(witness.characterId, witness);
      }
    };
    for (const actorId of event.actorIds) {
      const locationId = beforeRun.characterLocations[actorId];
      if (!locationId) throw new Error("CHARACTER_NOT_FOUND");
      witnessed.set(actorId, { characterId: actorId, locationId });
    }
    await mergeVisible(beforeRun, event.locationId);
    for (const characterId of movementCharacterIds) {
      const from = beforeRun.characterLocations[characterId];
      if (!from) throw new Error("CHARACTER_NOT_FOUND");
      await mergeVisible(beforeRun, from);
    }
    await mergeVisible(afterRun, event.locationId);
    for (const characterId of movementCharacterIds) {
      const to = afterRun.characterLocations[characterId];
      if (!to) throw new Error("CHARACTER_NOT_FOUND");
      await mergeVisible(afterRun, to);
    }
    for (const actorId of event.actorIds) {
      const locationId = afterRun.characterLocations[actorId];
      if (!locationId) throw new Error("CHARACTER_NOT_FOUND");
      witnessed.set(actorId, { characterId: actorId, locationId });
    }
    return filterAi([...witnessed.values()]);
  }
  if (
    event.type === "character.moved" ||
    event.type === "director.relocated" ||
    event.type === "schedule.relocated"
  ) {
    return filterAi([
      ...(await visibleWitnesses(story, run, event.from)),
      ...(await visibleWitnesses(story, run, event.to)),
      { characterId: event.actorId, locationId: event.to },
    ]);
  }
  if (event.type === "character.waited") {
    return filterAi([
      { characterId: event.actorId, locationId: event.locationId },
      ...(await visibleWitnesses(story, run, event.locationId)),
    ]);
  }
  if (event.type === "character.spoke") {
    const locationId = run.characterLocations[event.actorId];
    if (!locationId) throw new Error("CHARACTER_NOT_FOUND");
    if (event.channel !== "local") {
      return filterAi([{ characterId: event.actorId, locationId }]);
    }
    return filterAi([
      { characterId: event.actorId, locationId },
      ...(await visibleWitnesses(story, run, locationId)),
    ]);
  }
  return filterAi(await visibleWitnesses(story, run, run.currentLocationId));
}

function characterState(
  db: Database,
  runId: string,
  characterId: string,
  locationId: string,
) {
  const row = db
    .query<{ state_json: string; initialized: number }, [string, string]>(
      "SELECT state_json, initialized FROM characters WHERE run_id = ? AND character_id = ?",
    )
    .get(runId, characterId);
  if (!row) throw new Error("CHARACTER_NOT_FOUND");
  const values = parseStateJson(row.state_json, "INVALID_CHARACTER_STATE");
  return {
    state: { characterId, locationId, values },
    initialized: row.initialized === 1,
  };
}

function isDeterministicExplorationAction(action: PlayerAction): boolean {
  return (
    action.type === "move" ||
    action.type === "inspect" ||
    action.type === "take" ||
    action.type === "drop" ||
    action.type === "phone.search" ||
    action.type === "item.search"
  );
}

function actionQueryText(action: PlayerAction): string | undefined {
  if (action.type === "talk" || action.type === "phone.message") {
    return action.text;
  }
  if (action.type === "item.communicate" && action.mode === "message") {
    return action.text;
  }
  if (action.type === "phone.search" || action.type === "item.search") {
    return action.query;
  }
  return undefined;
}

function summarizeWorldLogAction(
  action: PlayerAction,
  locationId: string,
  narrative: string[],
): {
  actionType: string;
  locationId: string;
  summary: string;
  details?: Record<string, unknown>;
} {
  let summary: string;
  switch (action.type) {
    case "move":
      summary = `player moved to ${action.to}`;
      break;
    case "wait":
      summary = `player waited at ${locationId}`;
      break;
    case "talk":
      summary = `player talked to ${action.characterId}: ${action.text.slice(0, 160)}`;
      break;
    case "inspect":
      summary = `player inspected ${action.targetId}`;
      break;
    case "take":
      summary = `player took ${action.itemId}`;
      break;
    case "drop":
      summary = `player dropped ${action.itemId}`;
      break;
    case "use":
      summary = `player used ${action.itemId}${action.targetId ? ` on ${action.targetId}` : ""}`;
      break;
    case "phone.search":
      summary = `player searched archive for "${action.query.slice(0, 64)}"`;
      break;
    case "phone.call":
      summary = `player called ${action.characterId}`;
      break;
    case "phone.message":
      summary = `player messaged ${action.characterId}: ${action.text.slice(0, 160)}`;
      break;
    case "item.search":
      summary = `player searched ${action.itemId} for "${action.query.slice(0, 64)}"`;
      break;
    case "item.communicate":
      summary =
        action.mode === "message"
          ? `player messaged ${action.characterId} via ${action.itemId}: ${(action.text ?? "").slice(0, 160)}`
          : `player contacted ${action.characterId} via ${action.itemId}`;
      break;
  }
  return {
    actionType: action.type,
    locationId,
    summary,
    ...(narrative.length > 0 ? { details: { narrativeCount: narrative.length } } : {}),
  };
}

function isDirectInteractionAction(action: PlayerAction): boolean {
  return (
    action.type === "talk" ||
    action.type === "phone.call" ||
    action.type === "phone.message" ||
    action.type === "item.communicate"
  );
}

function detectCadenceReason(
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

function blockedCharacterIds(
  story: StoryRepository,
  run: RunSnapshot,
): string[] {
  return [
    ...new Set(
      story.storyIndex.recoveryGoals.flatMap((goal) =>
        run.flags[goal.blockedWhenFlag] === true
          ? goal.blockedCharacterIds
          : [],
      ),
    ),
  ].sort(compareIds);
}

async function loadNpc(
  db: Database,
  story: StoryRepository,
  world: ProjectedWorld,
  characterId: string,
  stagedPerceptions: MemoryRecord[],
  memoryTags: string[],
  queryText: string | undefined,
  sliceCharacter?: WorldSlice["characters"][number],
  anchored = false,
): Promise<{
  definition: CharacterDefinition;
  state: ReturnType<typeof characterState>["state"];
  location: LocationDefinition;
  memories: MemoryRecord[];
  initialMemories: MemoryRecord[];
  needsInitialization: boolean;
  allowedActions: PlayerAction[];
}> {
  const definition =
    sliceCharacter?.definition ?? (await story.loadCharacter(characterId));
  const locationId = world.run.characterLocations[characterId];
  if (!locationId) throw new Error("CHARACTER_NOT_FOUND");
  const loadedState = characterState(db, world.run.id, characterId, locationId);
  const initialization = previewCharacterInitialization(
    db,
    world.run.id,
    characterId,
    definition,
  );
  const privatePerceptions = stagedPerceptions.filter(
    (memory) => memory.characterId === characterId,
  );
  const location = await story.loadLocation(locationId);
  const perceivedLocation = {
    ...location,
    visibleCharacterIds: location.visibleCharacterIds.filter(
      (id) => world.run.characterLocations[id] === locationId,
    ),
    itemIds: Object.entries(world.run.itemHolders)
      .filter(
        ([, holder]) =>
          holder.type === "location" && holder.id === locationId,
      )
      .map(([itemId]) => itemId)
      .sort(compareIds),
  };
  const olderMemories = [
    ...retrieveMemories(db, {
      runId: world.run.id,
      characterId,
      tags: memoryTags,
      locationId,
      ...(queryText ? { queryText } : {}),
      limit: 20,
    }),
    ...(sliceCharacter?.memories ?? []),
  ];
  const memories: MemoryRecord[] = [];
  const seenMemoryIds = new Set<string>();
  for (const memory of [...privatePerceptions, ...initialization.memories]) {
    if (seenMemoryIds.has(memory.id)) continue;
    seenMemoryIds.add(memory.id);
    memories.push(memory);
  }
  let olderCount = 0;
  for (const memory of olderMemories) {
    if (seenMemoryIds.has(memory.id)) continue;
    seenMemoryIds.add(memory.id);
    memories.push(memory);
    olderCount += 1;
    if (olderCount === 20) break;
  }
  return {
    definition,
    state: loadedState.state,
    location: perceivedLocation,
    memories,
    initialMemories: initialization.memories,
    needsInitialization: !initialization.initialized,
    allowedActions: [
      { type: "wait" },
      ...(anchored ||
      story.storyIndex.recoveryGoals.some(
        (goal) =>
          world.run.flags[goal.blockedWhenFlag] === true &&
          goal.blockedCharacterIds.includes(characterId),
      )
        ? []
        : [...location.exits]
            .sort(compareIds)
            .map((to) => ({ type: "move" as const, to }))),
    ],
  };
}

function allCharacterProjection(
  db: Database,
  world: ProjectedWorld,
  initializedIds: Set<string>,
): TurnCommitProjection["characters"] {
  return db
    .query<
      {
        character_id: string;
        state_json: string;
        initialized: number;
      },
      [string]
    >(
      "SELECT character_id, state_json, initialized FROM characters WHERE run_id = ? ORDER BY character_id",
    )
    .all(world.run.id)
    .map((row) => ({
      characterId: row.character_id,
      locationId: world.run.characterLocations[row.character_id]!,
      values: parseStateJson(row.state_json, "INVALID_CHARACTER_STATE"),
      initialized: row.initialized === 1 || initializedIds.has(row.character_id),
    }));
}

function allItemProjection(
  db: Database,
  world: ProjectedWorld,
): TurnCommitProjection["items"] {
  return db
    .query<{ item_id: string; state_json: string }, [string]>(
      "SELECT item_id, state_json FROM items WHERE run_id = ? ORDER BY item_id",
    )
    .all(world.run.id)
    .map((row) => ({
      itemId: row.item_id,
      holder: world.run.itemHolders[row.item_id]!,
      state: parseStateJson(row.state_json, "INVALID_ITEM_STATE"),
    }));
}

async function executeTurnCore(
  input: RunTurnInput,
  metrics?: TurnMetrics,
): Promise<TurnResult> {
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
  const context = await ruleContext(
    input.db,
    input.story,
    run,
    action,
  );
  const validation = validateAction(context, action);
  if (!validation.ok) throw new Error(validation.code);

  const slice: WorldSlice = await retrieveWorldSlice({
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
  const relationships = loadPlayerRelationships(input.db, run.id);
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
      const inspectedCharacter =
        slice.characters.find((entry) => entry.definition.id === action.targetId)
          ?.definition ?? (await input.story.loadCharacter(action.targetId));
      narrative.push(
        `${inspectedCharacter.name}：${inspectedCharacter.publicDescription ?? inspectedCharacter.profile}`,
      );
    } else {
      const item = context.itemDefinitions.get(action.targetId);
      if (item) narrative.push(item.description);
    }
  }
  const events = applyAction(context, action);
  projectPlayerAction(world, action);
  const stagedPerceptions: MemoryRecord[] = stagePerceptions(
    run.turn + 1,
    events[0]!,
    await eventWitnesses(input.story, world.run, events[0]!),
  );
  const seenMutations = new Map<string, string>();
  const scriptedSpeechEventIds = new Set<string>();
  let handledByScriptedNpc = false;
  if (
    anchoredCharacterId &&
    isScriptedCharacter(input.story, anchoredCharacterId)
  ) {
    handledByScriptedNpc = true;
    const scriptedDef = await input.story.loadCharacter(anchoredCharacterId);
    const scriptedCfg = scriptedDef.scripted;
    const rawText =
      action.type === "talk" || action.type === "phone.message"
        ? action.text
        : action.type === "item.communicate"
          ? (action.text ?? "")
          : "";
    const lowerText = rawText.trim().toLowerCase();
    const matchedRule = scriptedCfg?.rules.find(
      (rule) =>
        conditionsMatch(world.run, rule.conditions, relationships) &&
        (rule.keywords.length === 0 ||
          rule.keywords.some((kw) => lowerText.includes(kw.toLowerCase()))),
    );
    if (matchedRule && matchedRule.effects.length > 0) {
      applyMutations(
        input.story,
        world,
        applyEffects(world.run, matchedRule.effects),
        seenMutations,
      );
    }
    const replyText =
      matchedRule?.reply ??
      (lowerText.length === 0 || /^(你好|您好|在吗|hello|hi|嗨)/.test(lowerText)
        ? (scriptedCfg?.greeting ?? "请问有什么需要？")
        : (scriptedCfg?.fallbackReply ?? scriptedCfg?.greeting ?? "请直接说明来意。"));
    const isPhoneChannel =
      action.type === "phone.call" ||
      action.type === "phone.message" ||
      action.type === "item.communicate";
    const channel =
      isPhoneChannel &&
      (action.type === "phone.call" ||
        (action.type === "item.communicate" && action.mode === "call"))
        ? "phone.call"
        : isPhoneChannel
          ? "phone.message"
          : "local";
    const spokeEvent: WorldEvent = {
      id: `${run.id}:${run.turn + 1}:speech:${scriptedDef.id}`,
      type: "character.spoke",
      actorId: scriptedDef.id,
      text: replyText,
      channel,
    };
    events.push(spokeEvent);
    scriptedSpeechEventIds.add(spokeEvent.id);
    narrative.push(`${scriptedDef.name}: ${replyText}`);
    stagedPerceptions.push(
      ...stagePerceptions(
        run.turn + 1,
        spokeEvent,
        await eventWitnesses(input.story, world.run, spokeEvent),
      ),
    );
  }
  applyItemUseOutcome(
    input.story,
    world,
    context,
    action,
    narrative,
    seenMutations,
    relationships,
  );
  await applyEligibleBeats(
    input.story,
    world,
    narrative,
    seenMutations,
    events,
    stagedPerceptions,
    relationships,
  );
  await resolvePhoneSearch(input.story, world, action, context);
  world.stagnationCount = isDeepStrictEqual(
    progressBefore,
    progressState(world),
  )
    ? world.stagnationCount + 1
    : 0;
  const relocationEventIds = new Set<string>();
  const periodChanged =
    nextTimeOfDay !== undefined &&
    previousTimeOfDay !== undefined &&
    nextTimeOfDay !== previousTimeOfDay;
  if (periodChanged && !world.run.endingId) {
    const blockedNow = new Set(blockedCharacterIds(input.story, world.run));
    for (const entry of input.story.characterIndex.characters) {
      if (entry.mode === "scripted" || !entry.schedule) continue;
      if (blockedNow.has(entry.id) || entry.id === anchoredCharacterId) continue;
      const slot = entry.schedule.find((s) => s.period === nextTimeOfDay);
      if (!slot) continue;
      const from = world.run.characterLocations[entry.id];
      if (!from || from === slot.locationId) continue;
      const beforeRun = cloneRun(world.run);
      await input.story.loadLocation(from);
      await input.story.loadLocation(slot.locationId);
      world.run.characterLocations[entry.id] = slot.locationId;
      const schedEvent: WorldEvent = {
        id: `${run.id}:${run.turn + 1}:schedule:${entry.id}`,
        type: "schedule.relocated",
        actorId: entry.id,
        from,
        to: slot.locationId,
      };
      events.push(schedEvent);
      relocationEventIds.add(schedEvent.id);
      stagedPerceptions.push(
        ...stagePerceptions(
          run.turn + 1,
          schedEvent,
          await eventWitnesses(input.story, beforeRun, schedEvent, world.run),
        ),
      );
    }
  }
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
  const hasActiveBlockedGoal = input.story.storyIndex.recoveryGoals.some(
    ({ blockedWhenFlag, alternateEventId }) =>
      world.run.flags[blockedWhenFlag] === true &&
      !world.discoveredEventIds.has(alternateEventId),
  );
  if (cadenceReason && !hasActiveBlockedGoal && !handledByScriptedNpc && !world.run.endingId) {
    const existingLog = store.listWorldLogSince(run.id, world.lastDirectorLogSeq);
    const latestSeq = store.latestWorldLogSeq(run.id);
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
        turn: run.turn + 1,
        actionType: worldLogEntry.actionType,
        locationId: worldLogEntry.locationId,
        summary: worldLogEntry.summary,
      },
    ];
    const recoveryIds = new Set(
      input.story.storyIndex.recoveryGoals.flatMap((goal) => [
        ...goal.recoveryEventIds,
        goal.alternateEventId,
      ]),
    );
    const alreadySelected = new Set(storyDefinitions.map(({ id }) => id));
    const cadenceCandidateEntries = input.story.storyIndex.events.filter(
      (entry) =>
        !recoveryIds.has(entry.id) &&
        !entry.forced &&
        entry.trigger?.type !== "random" &&
        !alreadySelected.has(entry.id),
    );
    const cadenceChoices = await eligibleEventDefinitions(
      input.story,
      world,
      cadenceCandidateEntries,
    );
    const characterRoster = await Promise.all(
      input.story.characterIndex.characters.map(async (entry) => {
        const def = await input.story.loadCharacter(entry.id);
        const rel = relationships[entry.id];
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
    const remainingBeats = input.story.storyIndex.beats
      .filter((entry) => !world.completedBeatIds.has(entry.id))
      .map((entry) => ({
        id: entry.id,
        phaseId: entry.phaseId,
        ...(entry.locationId ? { locationId: entry.locationId } : {}),
      }));
    const allowAwaken =
      !isDeterministicExplorationAction(action) || cadenceChoices.length > 0;
    const cadenceInput: DirectorCadenceInput = {
      protagonist: input.story.manifest.protagonist,
      cadenceReason,
      allowAwaken,
      worldState: {
        turn: run.turn + 1,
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
        blockedCharacterIds: blockedCharacterIds(input.story, world.run),
        validLocations: input.story.worldIndex.locations.map(({ id, name }) => ({
          id,
          name,
        })),
        progress: {
          totalBeats: input.story.storyIndex.beats.length,
          completedBeatIds: [...world.completedBeatIds].sort(compareIds),
          remainingBeats,
          endings: input.story.storyIndex.endings.map((ending) => ({
            id: ending.id,
            title: ending.title,
            requiresBeatIds: ending.requiresBeatIds,
          })),
          stagnationCount: world.stagnationCount,
          ...(nextTimeOfDay ? { timeOfDay: nextTimeOfDay } : {}),
        },
      },
      recentWorldLog,
      activeDirections: store.listActiveCharacterDirections(run.id, run.turn + 1),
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
        ? await planDirectorCadenceWithMetrics(cadenceInput, input.model, metrics)
        : await planDirectorCadence(cadenceInput, input.model);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "MODEL_TIMEOUT" || message === "MODEL_REQUEST_FAILED") {
        // Optional cadence patrol degrades gracefully on transient upstream timeout/network failure
        world.actionsSinceDirector = nextActionsSinceDirector;
      } else {
        throw error;
      }
    }
    if (directive) {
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
        await input.story.loadLocation(from);
        await input.story.loadLocation(relocation.toLocationId);
        world.run.characterLocations[relocation.characterId] =
          relocation.toLocationId;
        const event: WorldEvent = {
          id: `${run.id}:${run.turn + 1}:relocate:${relocation.characterId}`,
          type: "director.relocated",
          actorId: relocation.characterId,
          from,
          to: relocation.toLocationId,
        };
        events.push(event);
        relocationEventIds.add(event.id);
        stagedPerceptions.push(
          ...stagePerceptions(
            run.turn + 1,
            event,
            await eventWitnesses(input.story, beforeRun, event, world.run),
          ),
        );
      }
      for (const direction of directive.characterDirections) {
        world.stagedDirections.push({
          characterId: direction.characterId,
          objective: direction.objective,
          guidance: direction.guidance,
          issuedTurn: run.turn + 1,
          expiresAtTurn: run.turn + 1 + direction.ttlTurns,
        });
      }
      world.directorNotes = directive.directorNotes;
      world.lastDirectorLogSeq = latestSeq + 1;
      world.actionsSinceDirector = 0;
    }
  } else {
    world.actionsSinceDirector = nextActionsSinceDirector;
  }
  for (const definition of storyDefinitions) {
    const entry = input.story.storyIndex.events.find(
      ({ id }) => id === definition.id,
    );
    if (
      !entry ||
      !indexMatches(entry, world.run, world.run.turn + 1) ||
      (!entry.repeatable && world.discoveredEventIds.has(entry.id)) ||
      !conditionsMatch(world.run, definition.conditions)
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
      input.story,
      world,
      applyEffects(world.run, definition.effects),
      seenMutations,
    );
    world.discoveredEventIds.add(definition.id);
    narrative.push(...definition.narrative);
    const event: WorldEvent = {
      id: `${run.id}:${run.turn + 1}:story:${definition.id}`,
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
        run.turn + 1,
        event,
        await eventWitnesses(
          input.story,
          beforeRun,
          event,
          world.run,
          movementCharacterIds,
        ),
      ),
    );
  }
  const rootEventId = events[0]!.id;
  const deterministicExploration = isDeterministicExplorationAction(action);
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
  const sliceByCharacterId = new Map(
    slice.characters.map((character) => [character.definition.id, character]),
  );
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
          memoryTags,
          queryText,
          sliceByCharacterId.get(characterId),
          characterId === anchoredCharacterId,
        ),
      ),
  );
  const playerHeldItemIds = Object.entries(world.run.itemHolders)
    .filter(([, holder]) => holder.type === "player")
    .map(([id]) => id)
    .sort(compareIds);
  const npcInput = (npc: (typeof npcs)[number]): NpcInput => {
    const stageDirection =
      world.stagedDirections.find(
        (entry) => entry.characterId === npc.definition.id,
      ) ??
      store.getActiveCharacterDirection(
        run.id,
        npc.definition.id,
        run.turn + 1,
      );
    const entityLedger = store.listEntityLedger(run.id, npc.definition.id);
    const playerLedger = entityLedger.find((entry) => entry.entityId === "player");
    const isRemoteTarget =
      (action.type === "phone.call" ||
        action.type === "phone.message" ||
        action.type === "item.communicate") &&
      action.characterId === npc.definition.id;
    const playerInSameLocation =
      world.run.currentLocationId === npc.location.id;
    const knownEntities = [
      ...new Set([
        "player",
        ...npc.definition.relationships.map(({ characterId }) => characterId),
        ...npc.location.visibleCharacterIds,
        ...npc.location.itemIds,
        npc.location.id,
        ...entityLedger.map(({ entityId }) => entityId),
      ]),
    ].sort(compareIds);
    return {
      protagonist: input.story.manifest.protagonist,
      character: npc.definition,
      state: npc.state,
      memories: npc.memories,
      location: npc.location,
      groundTruth: {
        turn: run.turn + 1,
        locationId: npc.location.id,
        presentCharacterIds: npc.location.visibleCharacterIds,
        visibleItemIds: npc.location.itemIds,
        sceneItemIds: npc.location.itemIds,
        ...(playerInSameLocation ? { playerHeldItemIds } : {}),
        interactionChannel: isRemoteTarget ? "remote" : "local",
        playerInSameLocation,
        ...(nextTimeOfDay ? { timeOfDay: nextTimeOfDay } : {}),
        relationshipWithPlayer: {
          trust: playerLedger?.trust ?? 0,
          suspicion: playerLedger?.suspicion ?? 0,
          stance: playerLedger?.stance ?? "neutral",
        },
      },
      ...(stageDirection ? { stageDirection } : {}),
      ...(entityLedger.length > 0 ? { entityLedger } : {}),
      knownEntities,
      ...(stagedPerceptions.some(
        (memory) =>
          memory.characterId === npc.definition.id &&
          memory.eventId === events[0]!.id,
      )
        ? { playerAction: action }
        : {}),
      allowedActions: npc.allowedActions,
    };
  };
  let decisions: Array<Awaited<ReturnType<typeof decideNpc>>>;
  if (metrics) {
    const decisionResults = await Promise.allSettled(
      npcs.map((npc) =>
        decideNpcWithMetrics(npcInput(npc), input.model, metrics),
      ),
    );
    const rejectedDecision = decisionResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejectedDecision) throw rejectedDecision.reason;
    decisions = decisionResults.map(
      (result) => (result as PromiseFulfilledResult<
        Awaited<ReturnType<typeof decideNpc>>
      >).value,
    );
  } else {
    decisions = await Promise.all(
      npcs.map((npc) => decideNpc(npcInput(npc), input.model)),
    );
  }

  const stagedMemories: MemoryRecord[] = [
    ...npcs.flatMap(({ initialMemories }) => initialMemories),
    ...stagedPerceptions,
  ];
  for (const [index, decision] of decisions.entries()) {
    if (!decision.proposedAction) continue;
    const npc = npcs[index]!;
    const validation = validateNpcAction(
      { characterId: decision.characterId, location: npc.location },
      decision.proposedAction,
    );
    if (!validation.ok) {
      metrics?.rejectedProposals.push({
        source: "npc",
        code: validation.code,
      });
      throw new Error(validation.code);
    }
    const event = applyNpcAction(
      { characterId: decision.characterId, location: npc.location },
      decision.proposedAction,
      `${run.id}:${run.turn + 1}:npc:${decision.characterId}`,
    );
    if (event.type === "character.moved") {
      world.run.characterLocations[decision.characterId] = event.to;
    }
    events.push(event);
    stagedMemories.push(
      ...stagePerceptions(
        run.turn + 1,
        event,
        await eventWitnesses(input.story, world.run, event),
      ),
    );
  }
  const playerVisibleCharacterIds = new Set(
    decisions.some(({ speech }) => speech !== undefined)
      ? (
          await visibleWitnesses(
            input.story,
            world.run,
            world.run.currentLocationId,
          )
        ).map(({ characterId }) => characterId)
      : [],
  );
  const entityLedgerUpdates: EntityLedgerEntry[] = [];
  const rootEvent = events[0]!;
  if (rootEvent.type === "item.changed") {
    const itemDef = context.itemDefinitions.get(rootEvent.itemId);
    const itemLabel = itemDef
      ? `${itemDef.name}(${itemDef.id})`
      : rootEvent.itemId;
    const actorLabel =
      rootEvent.actorId === "player"
        ? `${input.story.manifest.protagonist.name}(player)`
        : rootEvent.actorId;
    const fact = `T${run.turn + 1}: ${actorLabel} ${rootEvent.action} ${itemLabel} @ ${context.currentLocation.name}`;
    for (const perception of stagedPerceptions) {
      if (perception.eventId !== rootEvent.id) continue;
      const existingItemLedger = store
        .listEntityLedger(run.id, perception.characterId)
        .find(({ entityId }) => entityId === rootEvent.itemId);
      entityLedgerUpdates.push({
        characterId: perception.characterId,
        entityId: rootEvent.itemId,
        stance: "witnessed",
        knownFacts: [...(existingItemLedger?.knownFacts ?? []), fact].slice(-4),
        updatedTurn: run.turn + 1,
      });
    }
  }
  for (const [index, decision] of decisions.entries()) {
    if (decision.speech) {
      const isPhoneTarget =
        (action.type === "phone.call" ||
          action.type === "phone.message" ||
          action.type === "item.communicate") &&
        decision.characterId === action.characterId;
      const channel =
        isPhoneTarget &&
        (action.type === "phone.call" ||
          (action.type === "item.communicate" && action.mode === "call"))
          ? "phone.call"
          : isPhoneTarget &&
              (action.type === "phone.message" ||
                (action.type === "item.communicate" && action.mode === "message"))
            ? "phone.message"
            : "local";
      const event: WorldEvent = {
        id: `${run.id}:${run.turn + 1}:speech:${decision.characterId}`,
        type: "character.spoke",
        actorId: decision.characterId,
        text: decision.speech,
        channel,
      };
      events.push(event);
      if (
        isPhoneTarget ||
        playerVisibleCharacterIds.has(decision.characterId)
      ) {
        narrative.push(`${npcs[index]!.definition.name}: ${decision.speech}`);
      }
      stagedMemories.push(
        ...stagePerceptions(
          run.turn + 1,
          event,
          await eventWitnesses(input.story, world.run, event),
        ),
      );
    }
    const existingPlayerLedger =
      decision.belief || decision.relationshipDelta
        ? store
            .listEntityLedger(run.id, decision.characterId)
            .find(({ entityId }) => entityId === "player")
        : undefined;
    if (decision.belief) {
      const cause = [...stagedMemories]
        .reverse()
        .find(
          (memory) =>
            memory.characterId === decision.characterId &&
            memory.turn === run.turn + 1 &&
            events.some(({ id }) => id === memory.eventId),
        );
      if (!cause) throw new Error("NPC_DECISION_WITHOUT_PERCEPTION");
      stagedMemories.push({
        id: `${run.id}:${run.turn + 1}:belief:${decision.characterId}`,
        characterId: decision.characterId,
        eventId: cause.eventId,
        kind: "inference",
        turn: run.turn + 1,
        locationId: world.run.characterLocations[decision.characterId]!,
        summary: decision.belief.summary,
        importance: 60,
        credibility: 60,
        tags: [...new Set(decision.belief.tags)],
      });
    }
    if (decision.belief || decision.relationshipDelta) {
      const nextTrust = Math.max(
        -10,
        Math.min(
          10,
          (existingPlayerLedger?.trust ?? 0) +
            (decision.relationshipDelta?.trustDelta ?? 0),
        ),
      );
      const nextSuspicion = Math.max(
        0,
        Math.min(
          10,
          (existingPlayerLedger?.suspicion ?? 0) +
            (decision.relationshipDelta?.suspicionDelta ?? 0),
        ),
      );
      entityLedgerUpdates.push({
        characterId: decision.characterId,
        entityId: "player",
        stance: decision.relationshipDelta
          ? deriveStance(nextTrust, nextSuspicion)
          : (existingPlayerLedger?.stance ?? "observing"),
        trust: nextTrust,
        suspicion: nextSuspicion,
        knownFacts: [
          ...(existingPlayerLedger?.knownFacts ?? []),
          ...(decision.belief ? [decision.belief.summary.slice(0, 200)] : []),
        ].slice(-8),
        updatedTurn: run.turn + 1,
      });
    }
  }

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
  const committed = commitTurn(
    input.db,
    run.id,
    input.requestId,
    run.turn,
    result,
    {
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
    },
    input.story,
  );
  const compactedCharacters = new Set(
    [
      ...npcs.map(({ definition }) => definition.id),
      ...stagedMemories.map(({ characterId }) => characterId),
    ].filter((id) => !isScriptedCharacter(input.story, id)),
  );
  for (const characterId of compactedCharacters) {
    store.compactCharacterMemories(run.id, characterId, run.turn + 1);
  }
  if (periodChanged || cadenceReason !== undefined) {
    spreadControlledGossip(input.db, input.story, world, run.turn + 1);
  }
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
