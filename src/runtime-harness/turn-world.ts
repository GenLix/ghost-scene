import type { Database } from "bun:sqlite";

import type {
  CharacterDirection,
  MemoryRecord,
  PlayerAction,
  RunSnapshot,
  StateMutation,
  WorldEvent,
} from "../contracts";
import {
  applyEffects,
  conditionsMatch,
  type RuleContext,
} from "../core/rules";
import {
  stagePerceptions,
  type PerceptionWitness,
} from "../core/perception";
import {
  loadRunEngineState,
  loadRunRandomState,
  type TurnCommitProjection,
} from "../store/runs";
import type { StoryRepository } from "../story/repository";

export interface ProjectedWorld {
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

export type RelationshipMap = Record<
  string,
  { trust: number; suspicion: number; stance: string }
>;

const MAX_RAW_SEARCH_CODE_POINTS = 1_024;
const MAX_RAW_SEARCH_BYTES = 4_096;

export function requireText(value: string, code: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(code);
  }
}

export function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function parseStateJson(
  value: string,
  code: string,
): Record<string, string | number | boolean> {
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

export function validateStoredStateJson(db: Database, runId: string): void {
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

export function cloneRun(run: RunSnapshot): RunSnapshot {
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

export function isScriptedCharacter(
  story: StoryRepository,
  characterId: string,
): boolean {
  return (
    story.characterIndex.characters.find(({ id }) => id === characterId)
      ?.mode === "scripted"
  );
}

export function timeOfDayForTurn(
  story: StoryRepository,
  turn: number,
): string | undefined {
  const cycle = story.manifest.timeCycle;
  if (!cycle) return undefined;
  return cycle.periods[
    Math.floor(turn / cycle.turnsPerPeriod) % cycle.periods.length
  ];
}

export function blockedCharacterIds(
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

export function projectWorld(db: Database, run: RunSnapshot): ProjectedWorld {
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

export async function ruleContext(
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
        phoneIndex.contacts
          .filter(({ callable }) => callable)
          .map(({ id }) => id),
      ),
      messageableCharacterIds: new Set(
        phoneIndex.contacts
          .filter(({ messageable }) => messageable)
          .map(({ id }) => id),
      ),
    },
  };
}

export function projectPlayerAction(
  world: ProjectedWorld,
  action: PlayerAction,
): void {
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

export function progressState(world: ProjectedWorld): unknown {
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

export function indexMatches(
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

export function applyMutations(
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
      case "reach_ending": {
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
}

export function applyItemUseOutcome(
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

export async function applyEligibleBeats(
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

export function canonicalAction(action: PlayerAction): PlayerAction {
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

export async function resolvePhoneSearch(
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

export async function visibleWitnesses(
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

export async function eventWitnesses(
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
          ? [
              {
                characterId: event.target,
                locationId: run.characterLocations[event.target]!,
              },
            ]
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
  if (event.type === "npc.interaction") {
    return filterAi([
      ...event.actorIds.map((actorId) => ({
        characterId: actorId,
        locationId: event.locationId,
      })),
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

export function isDeterministicExplorationAction(action: PlayerAction): boolean {
  return (
    action.type === "move" ||
    action.type === "inspect" ||
    action.type === "take" ||
    action.type === "drop" ||
    action.type === "phone.search" ||
    action.type === "item.search"
  );
}

export function isDirectInteractionAction(action: PlayerAction): boolean {
  return (
    action.type === "talk" ||
    action.type === "phone.call" ||
    action.type === "phone.message" ||
    action.type === "item.communicate"
  );
}

export function actionQueryText(action: PlayerAction): string | undefined {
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

export function summarizeWorldLogAction(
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

export function allCharacterProjection(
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

export function allItemProjection(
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
