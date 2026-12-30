import type { Database } from "bun:sqlite";

import type {
  CharacterState,
  MemoryRecord,
  PlayerAction,
  RunSnapshot,
} from "../contracts";
import { retrieveMemories } from "../core/perception";
import { MAX_DIRECTOR_CANDIDATE_EVENTS } from "../story/limits";
import type { StoryRepository } from "../story/repository";
import type { CharacterDefinition, LocationDefinition } from "../story/schema";
import {
  loadRun,
  previewCharacterInitialization,
} from "../store/runs";

const MEMORY_LIMIT = 20;

export interface WorldSlice {
  run: {
    id: string;
    turn: number;
    phaseId: string;
    locationId: string;
    flags: Record<string, boolean>;
  };
  location: LocationDefinition;
  adjacentLocations: Array<Pick<LocationDefinition, "id" | "name">>;
  affectedCharacterIds: string[];
  characters: Array<{
    definition: CharacterDefinition;
    state: CharacterState;
    memories: MemoryRecord[];
    needsInitialization: boolean;
  }>;
  candidateBeatIds: string[];
  candidateEventIds: string[];
  storyReads: string[];
}

export interface RetrieveWorldSliceInput {
  db: Database;
  story: StoryRepository;
  runId: string;
  action: PlayerAction;
  blockedGoalTags?: string[];
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort(compareIds);
}

function requiredTextSet(values: string[] | undefined, code: string): Set<string> {
  if (values === undefined) return new Set();
  if (
    !Array.isArray(values) ||
    values.some((value) => typeof value !== "string" || value.trim().length === 0)
  ) {
    throw new Error(code);
  }
  return new Set(values);
}

function indexEntryMatches(
  entry: {
    phaseId: string;
    locationId?: string;
    requiredFlags: string[];
    minTurn?: number;
    maxTurn?: number;
  },
  run: RunSnapshot,
): boolean {
  return (
    entry.phaseId === run.phaseId &&
    (entry.locationId === undefined || entry.locationId === run.currentLocationId) &&
    entry.requiredFlags.every((id) => run.flags[id] === true) &&
    (entry.minTurn === undefined || run.turn >= entry.minTurn) &&
    (entry.maxTurn === undefined || run.turn <= entry.maxTurn)
  );
}

function actionCharacterId(action: PlayerAction): string | undefined {
  switch (action.type) {
    case "talk":
    case "phone.call":
    case "phone.message":
    case "item.communicate":
      return action.characterId;
    default:
      return undefined;
  }
}

function actionIds(action: PlayerAction): string[] {
  switch (action.type) {
    case "move":
      return [action.to];
    case "talk":
    case "phone.call":
    case "phone.message":
      return [action.characterId];
    case "item.communicate":
      return [action.itemId, action.characterId];
    case "item.search":
      return [action.itemId];
    case "inspect":
      return [action.targetId];
    case "take":
    case "drop":
      return [action.itemId];
    case "use":
      return action.targetId === undefined
        ? [action.itemId]
        : [action.itemId, action.targetId];
    case "wait":
    case "phone.search":
      return [];
  }
}

export function turnMemoryTags(
  action: PlayerAction,
  locationId: string,
  phaseId: string,
  candidateBeatIds: string[],
  candidateEventIds: string[],
): string[] {
  return uniqueIds([
    ...actionIds(action),
    locationId,
    phaseId,
    ...candidateBeatIds,
    ...candidateEventIds,
  ]);
}

function actionIsLocallyPerceptible(action: PlayerAction): boolean {
  return action.type !== "phone.search" &&
    action.type !== "phone.call" &&
    action.type !== "phone.message" &&
    action.type !== "item.search" &&
    action.type !== "item.communicate";
}

function characterState(db: Database, runId: string, characterId: string): CharacterState {
  const row = db
    .query<{ location_id: string; state_json: string }, [string, string]>(
      "SELECT location_id, state_json FROM characters WHERE run_id = ? AND character_id = ?",
    )
    .get(runId, characterId);
  if (!row) throw new Error("CHARACTER_NOT_FOUND");

  let values: unknown;
  try {
    values = JSON.parse(row.state_json);
  } catch {
    throw new Error("INVALID_CHARACTER_STATE");
  }
  if (
    values === null ||
    Array.isArray(values) ||
    typeof values !== "object" ||
    Object.values(values).some(
      (value) =>
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean",
    )
  ) {
    throw new Error("INVALID_CHARACTER_STATE");
  }
  return {
    characterId,
    locationId: row.location_id,
    values: values as CharacterState["values"],
  };
}

export async function retrieveWorldSlice(
  input: RetrieveWorldSliceInput,
): Promise<WorldSlice> {
  const { value, reads } = await input.story.captureReads(() =>
    retrieveWorldSliceWithoutTrace(input),
  );
  return { ...value, storyReads: reads };
}

export async function retrieveTurnContext(
  input: RetrieveWorldSliceInput,
): Promise<Omit<WorldSlice, "storyReads" | "characters">> {
  const run = loadRun(input.db, input.runId);
  if (
    run.storyId !== input.story.manifest.id ||
    run.storyVersion !== input.story.manifest.version
  ) {
    throw new Error("STORY_MISMATCH");
  }

  const blockedGoalTags = requiredTextSet(
    input.blockedGoalTags,
    "INVALID_BLOCKED_GOAL_TAG",
  );
  const completedBeatIds = new Set(
    input.db
      .query<{ discovery_id: string }, [string]>(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'beat'",
      )
      .all(run.id)
      .map(({ discovery_id }) => discovery_id),
  );
  const candidateBeats = input.story.storyIndex.beats.filter(
    (entry) =>
      indexEntryMatches(entry, run) &&
      entry.requiresBeatIds.every((id) => completedBeatIds.has(id)),
  );
  const candidateEvents = input.story.storyIndex.events.filter(
    (entry) =>
      entry.trigger?.type !== "random" &&
      indexEntryMatches(entry, run) &&
      entry.blockedGoalTags.every((tag) => blockedGoalTags.has(tag)),
  );
  const candidateBeatIds = uniqueIds(candidateBeats.map(({ id }) => id));
  const candidateEventIds = uniqueIds(candidateEvents.map(({ id }) => id));
  if (candidateEventIds.length > MAX_DIRECTOR_CANDIDATE_EVENTS) {
    throw new Error("DIRECTOR_CANDIDATE_LIMIT_EXCEEDED");
  }

  const storyCharacterIds = new Set(
    input.story.characterIndex.characters.map(({ id }) => id),
  );
  const requireKnownCharacter = (id: string): void => {
    if (!storyCharacterIds.has(id)) throw new Error("UNKNOWN_CHARACTER");
    if (!Object.hasOwn(run.characterLocations, id)) throw new Error("CHARACTER_NOT_FOUND");
  };
  const explicitCharacterId = actionCharacterId(input.action);
  if (explicitCharacterId !== undefined) requireKnownCharacter(explicitCharacterId);
  for (const event of candidateEvents) {
    for (const actorId of event.actorIds) requireKnownCharacter(actorId);
  }

  const currentLocationIndex = input.story.worldIndex.locations.find(
    ({ id }) => id === run.currentLocationId,
  );
  if (!currentLocationIndex) throw new Error("UNKNOWN_LOCATION");
  const adjacentLocations = uniqueIds(currentLocationIndex.exits).map((id) => {
    const adjacent = input.story.worldIndex.locations.find((entry) => entry.id === id);
    if (!adjacent) throw new Error("UNKNOWN_LOCATION");
    return { id: adjacent.id, name: adjacent.name };
  });

  const location = await input.story.loadLocation(run.currentLocationId);
  if (location.id !== run.currentLocationId) throw new Error("LOCATION_STORY_MISMATCH");

  const scriptedIds = new Set(
    input.story.characterIndex.characters
      .filter((entry) => entry.mode === "scripted")
      .map(({ id }) => id),
  );
  const affectedIds = new Set<string>();
  if (explicitCharacterId !== undefined && !scriptedIds.has(explicitCharacterId)) {
    affectedIds.add(explicitCharacterId);
  }
  for (const id of location.visibleCharacterIds) {
    requireKnownCharacter(id);
    if (
      !scriptedIds.has(id) &&
      actionIsLocallyPerceptible(input.action) &&
      run.characterLocations[id] === run.currentLocationId
    ) {
      affectedIds.add(id);
    }
  }
  for (const event of candidateEvents) {
    if (event.forced) {
      for (const actorId of event.actorIds) {
        if (!scriptedIds.has(actorId)) affectedIds.add(actorId);
      }
    }
  }
  const affectedCharacterIds = uniqueIds(affectedIds);
  return {
    run: {
      id: run.id,
      turn: run.turn,
      phaseId: run.phaseId,
      locationId: run.currentLocationId,
      flags: run.flags,
    },
    location,
    adjacentLocations,
    affectedCharacterIds,
    candidateBeatIds,
    candidateEventIds,
  };
}

async function retrieveWorldSliceWithoutTrace(
  input: RetrieveWorldSliceInput,
): Promise<Omit<WorldSlice, "storyReads">> {
  const context = await retrieveTurnContext(input);
  const { run, affectedCharacterIds, candidateBeatIds, candidateEventIds } = context;
  const memoryTags = turnMemoryTags(
    input.action,
    run.locationId,
    run.phaseId,
    candidateBeatIds,
    candidateEventIds,
  );
  const characters: WorldSlice["characters"] = [];
  for (const characterId of affectedCharacterIds) {
    const definition = await input.story.loadCharacter(characterId);
    if (definition.id !== characterId) throw new Error("CHARACTER_STORY_MISMATCH");
    const state = characterState(input.db, run.id, characterId);
    const initialization = previewCharacterInitialization(
      input.db,
      run.id,
      characterId,
      definition,
    );
    const memories: MemoryRecord[] = [];
    const memoryIds = new Set<string>();
    for (const memory of [
      ...initialization.memories,
      ...retrieveMemories(input.db, {
        runId: run.id,
        characterId,
        tags: memoryTags,
        locationId: state.locationId,
        limit: MEMORY_LIMIT,
      }),
    ]) {
      if (memoryIds.has(memory.id)) continue;
      memoryIds.add(memory.id);
      memories.push(memory);
    }
    characters.push({
      definition,
      state,
      memories,
      needsInitialization: !initialization.initialized,
    });
  }

  return { ...context, characters };
}
