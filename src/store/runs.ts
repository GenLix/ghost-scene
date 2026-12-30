import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type {
  CharacterDirection,
  CharacterState,
  EntityLedgerEntry,
  MemoryRecord,
  RelationshipMap,
  RunSnapshot,
  TurnResult,
  WorldEvent,
} from "../contracts";
import {
  stagePerceptions,
  type PerceptionWitness,
} from "../core/perception";
import { conditionsMatch, scriptedReply } from "../core/rules";
import type { StoryRepository } from "../story/repository";
import type { CharacterDefinition, Effect } from "../story/schema";
import { communicationTurnFilter, indexMemoryForSearch } from "./database";

interface RunRow {
  id: string;
  installation_id: string;
  story_id: string;
  story_version: string;
  turn: number;
  current_location_id: string;
  phase_id: string;
  ending_id: string | null;
  flags_json: string;
}

const UINT32_MAX = 0xffff_ffff;

const PhoneUsedEventSchema = z.discriminatedUnion("action", [
  z
    .object({
      id: z.string(),
      type: z.literal("phone.used"),
      actorId: z.literal("player"),
      action: z.literal("search"),
      target: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("phone.used"),
      actorId: z.literal("player"),
      action: z.literal("call"),
      target: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("phone.used"),
      actorId: z.literal("player"),
      action: z.literal("message"),
      target: z.string(),
      text: z.string(),
    })
    .strict(),
]);

const ItemDeviceUsedEventSchema = z.discriminatedUnion("action", [
  z
    .object({
      id: z.string(),
      type: z.literal("item.device_used"),
      actorId: z.literal("player"),
      itemId: z.string(),
      action: z.literal("search"),
      target: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("item.device_used"),
      actorId: z.literal("player"),
      itemId: z.string(),
      action: z.literal("call"),
      target: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("item.device_used"),
      actorId: z.literal("player"),
      itemId: z.string(),
      action: z.literal("message"),
      target: z.string(),
      text: z.string(),
    })
    .strict(),
]);

const WorldEventSchema = z.union([
  z
    .object({
      id: z.string(),
      type: z.literal("player.moved"),
      actorId: z.literal("player"),
      from: z.string(),
      to: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("player.spoke"),
      actorId: z.literal("player"),
      characterId: z.string(),
      text: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("player.inspected"),
      actorId: z.literal("player"),
      targetId: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("player.waited"),
      actorId: z.literal("player"),
      locationId: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("item.changed"),
      actorId: z.string(),
      itemId: z.string(),
      action: z.enum(["take", "drop", "use"]),
      targetId: z.string().optional(),
    })
    .strict(),
  ...PhoneUsedEventSchema.options,
  ...ItemDeviceUsedEventSchema.options,
  z
    .object({
      id: z.string(),
      type: z.literal("character.waited"),
      actorId: z.string(),
      locationId: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("character.moved"),
      actorId: z.string(),
      from: z.string(),
      to: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("director.relocated"),
      actorId: z.string(),
      from: z.string(),
      to: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("schedule.relocated"),
      actorId: z.string(),
      from: z.string(),
      to: z.string(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("character.spoke"),
      actorId: z.string(),
      text: z.string(),
      channel: z.enum(["local", "phone.call", "phone.message"]),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("npc.interaction"),
      kind: z.enum(["dialogue", "activity", "memory_exchange"]),
      actorIds: z.array(z.string()).min(1).max(4),
      locationId: z.string(),
      summary: z.string().min(1),
      dialogue: z.string().min(1).optional(),
      allowSecrets: z.boolean().optional(),
      eavesdropped: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      id: z.string(),
      type: z.literal("story.event"),
      source: z.enum(["beat", "event"]),
      eventId: z.string(),
      actorIds: z.array(z.string()),
      locationId: z.string(),
      summary: z.string(),
      narrative: z.array(z.string()),
      image: z.string().min(1).optional(),
    })
    .strict(),
]);

const TurnResultSchema = z
  .object({
    turn: z.number().int().nonnegative(),
    narrative: z.array(z.string()),
    events: z.array(WorldEventSchema),
  })
  .strict();

const ScalarRecordSchema = z.record(
  z.string(),
  z.union([z.string(), z.number().finite(), z.boolean()]),
);
const TurnCommitProjectionSchema = z
  .object({
    currentLocationId: z.string().min(1),
    phaseId: z.string().min(1),
    endingId: z.string().min(1).optional(),
    flags: z.record(z.string(), z.boolean()),
    stagnationCount: z.number().int().nonnegative(),
    recoveryCounts: z.record(z.string(), z.number().int().nonnegative()),
    lastDirectorLogSeq: z.number().int().nonnegative().optional(),
    actionsSinceDirector: z.number().int().nonnegative().optional(),
    directorNotes: z.string().max(2_000).optional(),
    randomState: z
      .object({
        seed: z.number().int().min(0).max(UINT32_MAX),
        cursor: z.number().int().min(0).max(UINT32_MAX),
      })
      .strict(),
    characters: z.array(
      z
        .object({
          characterId: z.string().min(1),
          locationId: z.string().min(1),
          values: ScalarRecordSchema,
          initialized: z.boolean(),
        })
        .strict(),
    ),
    items: z.array(
      z
        .object({
          itemId: z.string().min(1),
          holder: z
            .object({
              type: z.enum(["player", "location", "character"]),
              id: z.string().min(1),
            })
            .strict(),
          state: ScalarRecordSchema,
        })
        .strict(),
    ),
    discoveries: z.array(
      z
        .object({
          kind: z.enum(["location", "beat", "event", "page"]),
          id: z.string().min(1),
        })
        .strict(),
    ),
    memories: z.array(
      z
        .object({
          id: z.string().min(1),
          characterId: z.string().min(1),
          eventId: z.string().min(1),
          kind: z.enum([
            "canon",
            "experienced",
            "witnessed",
            "hearsay",
            "inference",
            "reflection",
          ]),
          sourceCharacterId: z.string().min(1).optional(),
          turn: z.number().int().nonnegative(),
          locationId: z.string().min(1),
          summary: z.string().min(1),
          importance: z.number().int().min(0).max(100),
          credibility: z.number().int().min(0).max(100),
          tags: z.array(z.string().min(1)),
          pinned: z.boolean().optional(),
          archived: z.boolean().optional(),
        })
        .strict(),
    ),
    worldLogEntry: z
      .object({
        actionType: z.string().min(1),
        locationId: z.string().min(1),
        summary: z.string().min(1),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .optional(),
    characterDirections: z
      .array(
        z
          .object({
            characterId: z.string().min(1),
            objective: z.string().min(1).max(300),
            guidance: z.string().min(1).max(500),
            issuedTurn: z.number().int().nonnegative(),
            expiresAtTurn: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .optional(),
    entityLedgerUpdates: z
      .array(
        z
          .object({
            characterId: z.string().min(1),
            entityId: z.string().min(1),
            stance: z.string().min(1).max(64),
            trust: z.number().int().min(-10).max(10).optional(),
            suspicion: z.number().int().min(0).max(10).optional(),
            knownFacts: z.array(z.string().min(1).max(300)).max(12),
            updatedTurn: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

function requireId(value: string, code: string): void {
  if (value.trim().length === 0) throw new Error(code);
}

function requireUint32(value: number, code: string): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new Error(code);
  }
}

function parseTurnResult(value: unknown): TurnResult {
  const result = TurnResultSchema.safeParse(value);
  if (!result.success) throw new Error("INVALID_TURN_RESULT");
  return result.data;
}

function parseBooleanRecord(value: string, code: string): Record<string, boolean> {
  const parsed = JSON.parse(value) as unknown;
  if (
    parsed === null ||
    Array.isArray(parsed) ||
    typeof parsed !== "object" ||
    Object.values(parsed).some((entry) => typeof entry !== "boolean")
  ) {
    throw new Error(code);
  }
  return parsed as Record<string, boolean>;
}

function parseCountRecord(value: string): Record<string, number> {
  const parsed = JSON.parse(value) as unknown;
  if (
    parsed === null ||
    Array.isArray(parsed) ||
    typeof parsed !== "object" ||
    Object.values(parsed).some(
      (entry) => !Number.isInteger(entry) || (entry as number) < 0,
    )
  ) {
    throw new Error("INVALID_RECOVERY_COUNTS");
  }
  return parsed as Record<string, number>;
}

function snapshot(db: Database, row: RunRow): RunSnapshot {
  return {
    id: row.id,
    installationId: row.installation_id,
    storyId: row.story_id,
    storyVersion: row.story_version,
    turn: row.turn,
    currentLocationId: row.current_location_id,
    phaseId: row.phase_id,
    ...(row.ending_id === null ? {} : { endingId: row.ending_id }),
    flags: parseBooleanRecord(row.flags_json, "INVALID_RUN_FLAGS"),
    characterLocations: Object.fromEntries(
      db
        .query<{ character_id: string; location_id: string }, [string]>(
          "SELECT character_id, location_id FROM characters WHERE run_id = ?",
        )
        .all(row.id)
        .map(({ character_id, location_id }) => [character_id, location_id]),
    ),
    itemHolders: Object.fromEntries(
      db
        .query<
          {
            item_id: string;
            holder_type: "player" | "location" | "character";
            holder_id: string;
          },
          [string]
        >("SELECT item_id, holder_type, holder_id FROM items WHERE run_id = ?")
        .all(row.id)
        .map(({ item_id, holder_type, holder_id }) => [
          item_id,
          { type: holder_type, id: holder_id },
        ]),
    ),
  };
}

export interface RunEngineState {
  stagnationCount: number;
  recoveryCounts: Record<string, number>;
  lastDirectorLogSeq: number;
  actionsSinceDirector: number;
  directorNotes: string;
}

export function loadRunEngineState(
  db: Database,
  runId: string,
): RunEngineState {
  const row = db
    .query<
      {
        stagnation_count: number;
        recovery_counts_json: string;
        last_director_log_seq: number;
        actions_since_director: number;
        director_notes: string;
      },
      [string]
    >(
      "SELECT stagnation_count, recovery_counts_json, last_director_log_seq, actions_since_director, director_notes FROM run_engine_state WHERE run_id = ?",
    )
    .get(runId);
  if (!row) {
    if (!db.query("SELECT 1 FROM runs WHERE id = ?").get(runId)) {
      throw new Error("RUN_NOT_FOUND");
    }
    return {
      stagnationCount: 0,
      recoveryCounts: {},
      lastDirectorLogSeq: 0,
      actionsSinceDirector: 0,
      directorNotes: "",
    };
  }
  if (
    !Number.isInteger(row.stagnation_count) ||
    row.stagnation_count < 0 ||
    row.stagnation_count > 1_000_000
  ) {
    throw new Error("INVALID_STAGNATION_COUNT");
  }
  return {
    stagnationCount: row.stagnation_count,
    recoveryCounts: parseCountRecord(row.recovery_counts_json),
    lastDirectorLogSeq: row.last_director_log_seq ?? 0,
    actionsSinceDirector: row.actions_since_director ?? 0,
    directorNotes: row.director_notes ?? "",
  };
}

function fallbackRandomSeed(runId: string): number {
  let hash = 0x811c_9dc5;
  for (const byte of new TextEncoder().encode(runId)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  return hash;
}

export interface RunRandomState {
  seed: number;
  cursor: number;
}

export function loadRunRandomState(
  db: Database,
  runId: string,
): RunRandomState {
  requireId(runId, "RUN_ID_REQUIRED");
  const row = db
    .query<{ seed: number; cursor: number }, [string]>(
      "SELECT seed, cursor FROM run_random_state WHERE run_id = ?",
    )
    .get(runId);
  if (!row) {
    if (!db.query("SELECT 1 FROM runs WHERE id = ?").get(runId)) {
      throw new Error("RUN_NOT_FOUND");
    }
    return { seed: fallbackRandomSeed(runId), cursor: 0 };
  }
  requireUint32(row.seed, "INVALID_RANDOM_SEED");
  requireUint32(row.cursor, "INVALID_RANDOM_CURSOR");
  return row;
}

export function loadPlayerRelationships(
  db: Database,
  runId: string,
): RelationshipMap {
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

export function loadRun(db: Database, runId: string): RunSnapshot {
  requireId(runId, "RUN_ID_REQUIRED");
  const row = db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(runId);
  if (!row) throw new Error("RUN_NOT_FOUND");
  return snapshot(db, row);
}

function createRun(
  db: Database,
  installationId: string,
  story: StoryRepository,
  randomSeed?: number,
): RunSnapshot {
  if (randomSeed !== undefined) {
    requireUint32(randomSeed, "INVALID_RANDOM_SEED");
  }
  const id = crypto.randomUUID();
  const manifest = story.manifest;
  const seed =
    randomSeed ??
    crypto.getRandomValues(new Uint32Array(1))[0]!;
  db.query(
    "INSERT INTO runs (id, installation_id, story_id, story_version, current_location_id, phase_id) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    installationId,
    manifest.id,
    manifest.version,
    manifest.initialLocationId,
    manifest.initialPhaseId,
  );
  db.query("INSERT INTO run_engine_state (run_id) VALUES (?)").run(id);
  db.query(
    "INSERT INTO run_random_state (run_id, seed, cursor) VALUES (?, ?, 0)",
  ).run(id, seed);
  const insertCharacter = db.query(
    "INSERT INTO characters (run_id, character_id, location_id, initialized) VALUES (?, ?, ?, 0)",
  );
  for (const character of story.characterIndex.characters) {
    insertCharacter.run(id, character.id, character.initialLocationId);
  }
  const insertItem = db.query(
    "INSERT INTO items (run_id, item_id, holder_type, holder_id) VALUES (?, ?, ?, ?)",
  );
  for (const item of manifest.initialItemHolders) {
    insertItem.run(id, item.itemId, item.holder.type, item.holder.id);
  }
  const insertDiscovery = db.query(
    "INSERT INTO discoveries (run_id, kind, discovery_id) VALUES (?, 'location', ?)",
  );
  for (const locationId of manifest.initialConfirmedLocationIds) {
    insertDiscovery.run(id, locationId);
  }
  return loadRun(db, id);
}

export async function getOrCreateRun(
  db: Database,
  installationId: string,
  story: StoryRepository,
  randomSeed?: number,
): Promise<RunSnapshot> {
  requireId(installationId, "INSTALLATION_ID_REQUIRED");
  if (randomSeed !== undefined) {
    requireUint32(randomSeed, "INVALID_RANDOM_SEED");
  }
  const existing = db
    .query<{ id: string; story_id: string; story_version: string }, [string]>(
      "SELECT id, story_id, story_version FROM runs WHERE installation_id = ?",
    )
    .get(installationId);
  if (existing) {
    if (
      existing.story_id !== story.manifest.id ||
      existing.story_version !== story.manifest.version
    ) {
      throw new Error("STORY_MISMATCH");
    }
    if (
      randomSeed !== undefined &&
      loadRunRandomState(db, existing.id).seed !== randomSeed
    ) {
      throw new Error("RANDOM_SEED_MISMATCH");
    }
    return loadRun(db, existing.id);
  }
  return db
    .transaction(() => {
      const raced = db
        .query<{ id: string; story_id: string; story_version: string }, [string]>(
          "SELECT id, story_id, story_version FROM runs WHERE installation_id = ?",
        )
        .get(installationId);
      if (!raced) return createRun(db, installationId, story, randomSeed);
      if (
        raced.story_id !== story.manifest.id ||
        raced.story_version !== story.manifest.version
      ) {
        throw new Error("STORY_MISMATCH");
      }
      if (
        randomSeed !== undefined &&
        loadRunRandomState(db, raced.id).seed !== randomSeed
      ) {
        throw new Error("RANDOM_SEED_MISMATCH");
      }
      return loadRun(db, raced.id);
    })
    .immediate();
}

export const RestartRequestSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("current"),
      expectedRunId: z.string().uuid(),
    })
    .strict(),
  z.object({ mode: z.literal("upgrade") }).strict(),
]);
export type RestartRequest = z.infer<typeof RestartRequestSchema>;

export async function restartRun(
  db: Database,
  installationId: string,
  story: StoryRepository,
  request: RestartRequest,
  randomSeed?: number,
): Promise<RunSnapshot> {
  requireId(installationId, "INSTALLATION_ID_REQUIRED");
  const parsed = RestartRequestSchema.safeParse(request);
  if (!parsed.success) throw new Error("INVALID_RESTART_REQUEST");
  if (randomSeed !== undefined) {
    requireUint32(randomSeed, "INVALID_RANDOM_SEED");
  }
  return db
    .transaction(() => {
      const current = db
        .query<
          { id: string; story_id: string; story_version: string },
          [string]
        >(
          "SELECT id, story_id, story_version FROM runs WHERE installation_id = ?",
        )
        .get(installationId);
      if (!current) throw new Error("RUN_MISMATCH");
      const storyMatches =
        current.story_id === story.manifest.id &&
        current.story_version === story.manifest.version;
      if (parsed.data.mode === "current") {
        if (current.id !== parsed.data.expectedRunId) {
          throw new Error("RUN_MISMATCH");
        }
        if (!storyMatches) throw new Error("STORY_MISMATCH");
      } else if (storyMatches) {
        throw new Error("RUN_MISMATCH");
      }
      const deleted = db
        .query("DELETE FROM runs WHERE installation_id = ? AND id = ?")
        .run(installationId, current.id);
      if (deleted.changes === 0) throw new Error("RUN_MISMATCH");
      return createRun(db, installationId, story, randomSeed);
    })
    .immediate();
}

export interface CharacterInitializationPreview {
  initialized: boolean;
  memories: MemoryRecord[];
}

export function previewCharacterInitialization(
  db: Database,
  runId: string,
  characterId: string,
  definition: CharacterDefinition,
): CharacterInitializationPreview {
  const row = db
    .query<{ initialized: number; location_id: string }, [string, string]>(
      "SELECT initialized, location_id FROM characters WHERE run_id = ? AND character_id = ?",
    )
    .get(runId, characterId);
  if (!row) throw new Error("CHARACTER_NOT_FOUND");
  if (definition.id !== characterId) throw new Error("CHARACTER_STORY_MISMATCH");
  if (row.initialized === 1) return { initialized: true, memories: [] };
  if (definition.mode === "scripted") {
    return { initialized: true, memories: [] };
  }
  return {
    initialized: false,
    memories: definition.initialMemories.map((memory, index) => ({
      id: `initial:${runId}:${characterId}:${index}`,
      characterId,
      eventId: `initial:${characterId}:${index}`,
      kind: "experienced",
      turn: 0,
      locationId: row.location_id,
      summary: memory.summary,
      importance: memory.importance,
      credibility: memory.credibility,
      tags: [...new Set(memory.tags)],
      ...(memory.pinned === true || memory.importance >= 90
        ? { pinned: true }
        : {}),
    })),
  };
}

export async function ensureCharacterInitialized(
  db: Database,
  runId: string,
  characterId: string,
  story: StoryRepository,
): Promise<void> {
  requireId(runId, "RUN_ID_REQUIRED");
  requireId(characterId, "CHARACTER_ID_REQUIRED");
  const run = db
    .query<{ story_id: string; story_version: string }, [string]>(
      "SELECT story_id, story_version FROM runs WHERE id = ?",
    )
    .get(runId);
  if (!run) throw new Error("RUN_NOT_FOUND");
  if (run.story_id !== story.manifest.id || run.story_version !== story.manifest.version) {
    throw new Error("STORY_MISMATCH");
  }
  const character = db
    .query<{ initialized: number }, [string, string]>(
      "SELECT initialized FROM characters WHERE run_id = ? AND character_id = ?",
    )
    .get(runId, characterId);
  if (!character) throw new Error("CHARACTER_NOT_FOUND");
  if (character.initialized === 1) return;

  const definition = await story.loadCharacter(characterId);
  const preview = previewCharacterInitialization(
    db,
    runId,
    characterId,
    definition,
  );
  if (preview.initialized) return;
  db.transaction(() => {
    const current = db
      .query<{ initialized: number; location_id: string }, [string, string]>(
        "SELECT initialized, location_id FROM characters WHERE run_id = ? AND character_id = ?",
      )
      .get(runId, characterId);
    if (!current) throw new Error("CHARACTER_NOT_FOUND");
    if (current.initialized === 1) return;

    const insertMemory = db.query(
      "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility, pinned, archived) VALUES (?, ?, ?, ?, 'experienced', NULL, 0, ?, ?, ?, ?, ?, 0)",
    );
    const insertTag = db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)");
    for (const memory of preview.memories) {
      const memoryId = memory.id;
      insertMemory.run(
        memoryId,
        runId,
        characterId,
        memory.eventId,
        current.location_id,
        memory.summary,
        memory.importance,
        memory.credibility,
        memory.pinned ? 1 : 0,
      );
      const uniqueTags = [...new Set(memory.tags)];
      for (const tag of uniqueTags) insertTag.run(memoryId, tag);
      indexMemoryForSearch(db, {
        memoryId,
        runId,
        characterId,
        summary: memory.summary,
        tags: uniqueTags,
      });
    }
    db.query(
      "UPDATE characters SET initialized = 1 WHERE run_id = ? AND character_id = ? AND initialized = 0",
    ).run(runId, characterId);
  }).immediate();
}

export function beginRequest(
  db: Database,
  runId: string,
  requestId: string,
): "new" | "committed" {
  requireId(runId, "RUN_ID_REQUIRED");
  requireId(requestId, "REQUEST_ID_REQUIRED");
  const row = db
    .query<{ committed: number }, [string, string]>(
      "SELECT 1 AS committed FROM turn_requests WHERE run_id = ? AND request_id = ?",
    )
    .get(runId, requestId);
  return row ? "committed" : "new";
}

export function loadCommittedRequest(
  db: Database,
  runId: string,
  requestId: string,
): TurnResult | undefined {
  requireId(runId, "RUN_ID_REQUIRED");
  requireId(requestId, "REQUEST_ID_REQUIRED");
  const row = db
    .query<{ result_json: string }, [string, string]>(
      "SELECT result_json FROM turn_requests WHERE run_id = ? AND request_id = ?",
    )
    .get(runId, requestId);
  if (!row) return undefined;
  try {
    return parseTurnResult(JSON.parse(row.result_json));
  } catch {
    throw new Error("INVALID_TURN_RESULT");
  }
}

export function loadRecentNarratives(
  db: Database,
  runId: string,
): Pick<TurnResult, "turn" | "narrative">[] {
  requireId(runId, "RUN_ID_REQUIRED");
  const rows = db.query<{ result_json: string }, [string]>(
    `SELECT result_json FROM turn_requests
     WHERE run_id = ? AND json_valid(result_json)
       AND json_array_length(result_json, '$.narrative') > 0
     ORDER BY json_extract(result_json, '$.turn') DESC LIMIT 10`,
  ).all(runId);
  return rows.reverse().map(({ result_json }) => {
    const { turn, narrative } = parseTurnResult(JSON.parse(result_json));
    return { turn, narrative };
  });
}

export function loadCommunicationTurns(db: Database, runId: string): TurnResult[] {
  requireId(runId, "RUN_ID_REQUIRED");
  const rows = db.query<{ result_json: string }, [string]>(
    `SELECT result_json FROM turn_requests
     WHERE run_id = ? AND ${communicationTurnFilter}
     ORDER BY json_extract(result_json, '$.turn')`,
  ).all(runId);
  return rows.map(({ result_json }) => parseTurnResult(JSON.parse(result_json)));
}

export function loadCommittedTurns(
  db: Database,
  runId: string,
): TurnResult[] {
  requireId(runId, "RUN_ID_REQUIRED");
  const run = db
    .query<{ turn: number }, [string]>("SELECT turn FROM runs WHERE id = ?")
    .get(runId);
  if (!run) throw new Error("RUN_NOT_FOUND");
  try {
    const results = db
      .query<{ result_json: string }, [string]>(
        "SELECT result_json FROM turn_requests WHERE run_id = ?",
      )
      .all(runId)
      .map(({ result_json }) => parseTurnResult(JSON.parse(result_json)))
      .sort((left, right) => left.turn - right.turn);
    if (
      results.length !== run.turn ||
      results.some(({ turn }, index) => turn !== index + 1)
    ) {
      throw new Error("INVALID_TURN_HISTORY");
    }
    return results;
  } catch {
    throw new Error("INVALID_TURN_HISTORY");
  }
}

export function commitTurn(
  db: Database,
  runId: string,
  requestId: string,
  expectedTurn: number,
  result: TurnResult,
  projection?: TurnCommitProjection,
  story?: StoryRepository,
): TurnResult {
  requireId(runId, "RUN_ID_REQUIRED");
  requireId(requestId, "REQUEST_ID_REQUIRED");
  if (!Number.isInteger(expectedTurn) || expectedTurn < 0) throw new Error("INVALID_EXPECTED_TURN");
  const parsedResult = parseTurnResult(result);
  const parsedProjection = projection
    ? TurnCommitProjectionSchema.safeParse(projection)
    : undefined;
  if (parsedProjection && !parsedProjection.success) {
    throw new Error("INVALID_TURN_PROJECTION");
  }
  if (projection && !story) throw new Error("STORY_AUTHORITY_REQUIRED");
  const safeProjection = parsedProjection?.data;
  const resultJson = JSON.stringify(parsedResult);

  db.transaction(() => {
    if (
      db
        .query<{ committed: number }, [string, string]>(
          "SELECT 1 AS committed FROM turn_requests WHERE run_id = ? AND request_id = ?",
        )
        .get(runId, requestId)
    ) {
      return;
    }
    const current = db
      .query<{ ending_id: string | null }, [string]>(
        "SELECT ending_id FROM runs WHERE id = ?",
      )
      .get(runId);
    if (!current) throw new Error("RUN_NOT_FOUND");
    if (current.ending_id !== null) throw new Error("GAME_ALREADY_ENDED");
    if (parsedResult.turn !== expectedTurn + 1) throw new Error("RESULT_TURN_MISMATCH");
    if (safeProjection && story) {
      validateProjectionAuthority(
        db,
        runId,
        expectedTurn,
        parsedResult,
        safeProjection,
        story,
      );
    }
    const update = db
      .query(
        safeProjection
          ? "UPDATE runs SET turn = turn + 1, current_location_id = ?, phase_id = ?, ending_id = ?, flags_json = ? WHERE id = ? AND turn = ? AND ending_id IS NULL"
          : "UPDATE runs SET turn = turn + 1 WHERE id = ? AND turn = ? AND ending_id IS NULL",
      )
      .run(
        ...(safeProjection
          ? [
              safeProjection.currentLocationId,
              safeProjection.phaseId,
              safeProjection.endingId ?? null,
              JSON.stringify(safeProjection.flags),
              runId,
              expectedTurn,
            ]
          : [runId, expectedTurn]),
      );
    if (update.changes !== 1) throw new Error("TURN_CONFLICT");
    if (safeProjection) {
      const prevEngine = loadRunEngineState(db, runId);
      const nextLogSeq = safeProjection.worldLogEntry
        ? Number(
            db
              .query(
                "INSERT INTO world_log (run_id, turn, action_type, location_id, summary, details_json) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .run(
                runId,
                parsedResult.turn,
                safeProjection.worldLogEntry.actionType,
                safeProjection.worldLogEntry.locationId,
                safeProjection.worldLogEntry.summary,
                JSON.stringify(safeProjection.worldLogEntry.details ?? {}),
              ).lastInsertRowid,
          )
        : prevEngine.lastDirectorLogSeq;
      // Only a completed patrol consumes the pending log. Use the actual
      // sequence because other runs share the world's autoincrement counter.
      const lastDirectorLogSeq =
        safeProjection.lastDirectorLogSeq !== undefined &&
        safeProjection.lastDirectorLogSeq > prevEngine.lastDirectorLogSeq
          ? nextLogSeq
          : prevEngine.lastDirectorLogSeq;
      db.query(
        `INSERT INTO run_engine_state
          (run_id, stagnation_count, recovery_counts_json, last_director_log_seq, actions_since_director, director_notes)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           stagnation_count = excluded.stagnation_count,
           recovery_counts_json = excluded.recovery_counts_json,
           last_director_log_seq = excluded.last_director_log_seq,
           actions_since_director = excluded.actions_since_director,
           director_notes = excluded.director_notes`,
      ).run(
        runId,
        safeProjection.stagnationCount,
        JSON.stringify(safeProjection.recoveryCounts),
        lastDirectorLogSeq,
        safeProjection.actionsSinceDirector ?? prevEngine.actionsSinceDirector,
        safeProjection.directorNotes ?? prevEngine.directorNotes,
      );
      db.query(
        "INSERT INTO run_random_state (run_id, seed, cursor) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET cursor = excluded.cursor",
      ).run(
        runId,
        safeProjection.randomState.seed,
        safeProjection.randomState.cursor,
      );
      commitProjection(db, runId, safeProjection, story);
    }
    db.query(
      "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, ?, ?)",
    ).run(runId, requestId, resultJson);
  }).immediate();
  const committed = loadCommittedRequest(db, runId, requestId);
  if (!committed) throw new Error("REQUEST_COMMIT_FAILED");
  return committed;
}

function exactIds(
  actual: string[],
  expected: string[],
  duplicateCode: string,
  coverageCode: string,
): void {
  if (new Set(actual).size !== actual.length) throw new Error(duplicateCode);
  const left = [...actual].sort();
  const right = [...expected].sort();
  if (!isDeepStrictEqual(left, right)) throw new Error(coverageCode);
}

function validateStoryEventAuthority(
  event: Extract<WorldEvent, { type: "story.event" }>,
  runId: string,
  nextTurn: number,
  projection: TurnCommitProjection,
  story: StoryRepository,
): void {
  if (event.source === "beat") {
    const entry = story.storyIndex.beats.find(({ id }) => id === event.eventId);
    if (!entry) throw new Error("UNKNOWN_BEAT");
    const beat = story.loadedBeat(event.eventId);
    const expectedLocationId = entry.locationId ?? projection.currentLocationId;
    const expectedActorIds = [
      ...new Set(
        beat?.effects.flatMap((effect) =>
          effect.type === "move_character" ? [effect.characterId] : [],
        ) ?? [],
      ),
    ];
    if (
      !beat ||
      beat.id !== entry.id ||
      event.id !== `${runId}:${nextTurn}:beat:${entry.id}` ||
      !isDeepStrictEqual(event.actorIds, expectedActorIds) ||
      event.locationId !== expectedLocationId ||
      event.summary !== (beat.narrative[0] ?? beat.id) ||
      !isDeepStrictEqual(event.narrative, beat.narrative) ||
      event.image !== beat.image
    ) {
      throw new Error("INVALID_STORY_EVENT");
    }
    return;
  }

  const entry = story.storyIndex.events.find(({ id }) => id === event.eventId);
  if (!entry) throw new Error("UNKNOWN_EVENT");
  const authored = story.loadedEvent(event.eventId);
  const expectedLocationId = entry.locationId ?? projection.currentLocationId;
  if (
    !authored ||
    authored.id !== entry.id ||
    event.id !== `${runId}:${nextTurn}:story:${entry.id}` ||
    !isDeepStrictEqual(entry.actorIds, authored.actorIds) ||
    !isDeepStrictEqual(event.actorIds, entry.actorIds) ||
    event.locationId !== expectedLocationId ||
    event.summary !== authored.summary ||
    !isDeepStrictEqual(event.narrative, authored.narrative) ||
    event.image !== authored.image
  ) {
    throw new Error("INVALID_STORY_EVENT");
  }
}

function cloneRunSnapshot(run: RunSnapshot): RunSnapshot {
  return {
    ...run,
    flags: { ...run.flags },
    characterLocations: { ...run.characterLocations },
    itemHolders: structuredClone(run.itemHolders),
  };
}

function movementCharacterIds(effects: Effect[]): string[] {
  return [
    ...new Set(
      effects.flatMap((effect) =>
        effect.type === "move_character" ? [effect.characterId] : [],
      ),
    ),
  ];
}

function applyCharacterMovements(run: RunSnapshot, effects: Effect[]): void {
  for (const effect of effects) {
    if (effect.type !== "move_character") continue;
    if (!Object.hasOwn(run.characterLocations, effect.characterId)) {
      throw new Error("INVALID_PERCEPTION_MEMORY");
    }
    run.characterLocations[effect.characterId] = effect.locationId;
  }
}

function storyEventEffects(
  story: StoryRepository,
  event: Extract<WorldEvent, { type: "story.event" }>,
): Effect[] {
  const definition =
    event.source === "beat"
      ? story.loadedBeat(event.eventId)
      : story.loadedEvent(event.eventId);
  if (!definition) throw new Error("INVALID_PERCEPTION_MEMORY");
  return definition.effects;
}

function itemUseEffects(
  story: StoryRepository,
  relationships: RelationshipMap,
  run: RunSnapshot,
  event: Extract<WorldEvent, { type: "item.changed" }>,
): Effect[] {
  if (event.action !== "use") return [];
  const items = story.loadedItems();
  const item = items?.find(({ id }) => id === event.itemId);
  if (!item) throw new Error("INVALID_PERCEPTION_MEMORY");
  const matching = item.useOutcomes.filter(
    (outcome) =>
      outcome.targetId === event.targetId &&
      conditionsMatch(run, outcome.conditions, relationships),
  );
  if (matching.length > 1) throw new Error("INVALID_PERCEPTION_MEMORY");
  return matching[0]?.effects ?? [];
}

function loadedVisibleWitnesses(
  story: StoryRepository,
  run: RunSnapshot,
  locationId: string,
): PerceptionWitness[] {
  const location = story.loadedLocation(locationId);
  if (!location) throw new Error("INVALID_PERCEPTION_MEMORY");
  const visible = new Set(location.visibleCharacterIds);
  return Object.entries(run.characterLocations)
    .filter(
      ([characterId, characterLocationId]) =>
        characterLocationId === locationId && visible.has(characterId),
    )
    .map(([characterId]) => ({ characterId, locationId }));
}

function isScriptedCharacterId(
  story: StoryRepository,
  characterId: string,
): boolean {
  return (
    story.characterIndex.characters.find(({ id }) => id === characterId)
      ?.mode === "scripted"
  );
}

function canonicalEventWitnesses(
  story: StoryRepository,
  beforeRun: RunSnapshot,
  event: WorldEvent,
  afterRun: RunSnapshot,
  movementIds: string[],
): PerceptionWitness[] {
  const filterAi = (witnesses: PerceptionWitness[]): PerceptionWitness[] =>
    witnesses.filter(
      ({ characterId }) => !isScriptedCharacterId(story, characterId),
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
      ...loadedVisibleWitnesses(story, run, event.from),
      ...loadedVisibleWitnesses(story, run, event.to),
    ]);
  }
  if (event.type === "player.spoke") {
    const witnessed = new Map(
      loadedVisibleWitnesses(story, run, run.currentLocationId).map(
        (witness) => [witness.characterId, witness],
      ),
    );
    const targetLocation = run.characterLocations[event.characterId];
    if (!targetLocation) throw new Error("INVALID_PERCEPTION_MEMORY");
    witnessed.set(event.characterId, {
      characterId: event.characterId,
      locationId: targetLocation,
    });
    return filterAi([...witnessed.values()]);
  }
  if (event.type === "story.event") {
    const witnessed = new Map<string, PerceptionWitness>();
    const mergeVisible = (snapshot: RunSnapshot, locationId: string): void => {
      for (const witness of loadedVisibleWitnesses(story, snapshot, locationId)) {
        witnessed.set(witness.characterId, witness);
      }
    };
    for (const actorId of event.actorIds) {
      const locationId = beforeRun.characterLocations[actorId];
      if (!locationId) throw new Error("INVALID_PERCEPTION_MEMORY");
      witnessed.set(actorId, { characterId: actorId, locationId });
    }
    mergeVisible(beforeRun, event.locationId);
    for (const characterId of movementIds) {
      const from = beforeRun.characterLocations[characterId];
      if (!from) throw new Error("INVALID_PERCEPTION_MEMORY");
      mergeVisible(beforeRun, from);
    }
    mergeVisible(afterRun, event.locationId);
    for (const characterId of movementIds) {
      const to = afterRun.characterLocations[characterId];
      if (!to) throw new Error("INVALID_PERCEPTION_MEMORY");
      mergeVisible(afterRun, to);
    }
    for (const actorId of event.actorIds) {
      const locationId = afterRun.characterLocations[actorId];
      if (!locationId) throw new Error("INVALID_PERCEPTION_MEMORY");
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
      ...loadedVisibleWitnesses(story, run, event.from),
      ...loadedVisibleWitnesses(story, run, event.to),
      { characterId: event.actorId, locationId: event.to },
    ]);
  }
  if (event.type === "character.waited") {
    return filterAi([
      { characterId: event.actorId, locationId: event.locationId },
      ...loadedVisibleWitnesses(story, run, event.locationId),
    ]);
  }
  if (event.type === "npc.interaction") {
    return filterAi([
      ...event.actorIds.map((actorId) => ({
        characterId: actorId,
        locationId: event.locationId,
      })),
      ...loadedVisibleWitnesses(story, run, event.locationId),
    ]);
  }
  if (event.type === "character.spoke") {
    const locationId = run.characterLocations[event.actorId];
    if (!locationId) throw new Error("INVALID_PERCEPTION_MEMORY");
    if (event.channel !== "local") {
      return filterAi([{ characterId: event.actorId, locationId }]);
    }
    return filterAi([
      { characterId: event.actorId, locationId },
      ...loadedVisibleWitnesses(story, run, locationId),
    ]);
  }
  return filterAi(loadedVisibleWitnesses(story, run, run.currentLocationId));
}

function reconstructPerceptions(
  db: Database,
  runId: string,
  turn: number,
  events: WorldEvent[],
  projection: TurnCommitProjection,
  story: StoryRepository,
): MemoryRecord[] {
  const run = loadRun(db, runId);
  const memories: MemoryRecord[] = [];
  let relationships: RelationshipMap | undefined;
  for (const event of events) {
    const beforeRun = cloneRunSnapshot(run);
    let movementIds: string[] = [];
    if (event.type === "player.moved") {
      if (
        event.from !== run.currentLocationId ||
        !story.loadedLocation(event.from)?.exits.includes(event.to)
      ) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
      run.currentLocationId = event.to;
    } else if (event.type === "player.waited") {
      if (event.locationId !== run.currentLocationId) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
    } else if (event.type === "item.changed") {
      if (event.action === "take") {
        run.itemHolders[event.itemId] = { type: "player", id: "player" };
      } else if (event.action === "drop") {
        run.itemHolders[event.itemId] = {
          type: "location",
          id: run.currentLocationId,
        };
      }
    } else if (event.type === "character.spoke" && isScriptedCharacterId(story, event.actorId)) {
      const speaker = story.loadedCharacter(event.actorId);
      if (!speaker) throw new Error("INVALID_PERCEPTION_MEMORY");
      relationships ??= loadPlayerRelationships(db, runId);
      const reply = scriptedReply(run, speaker, events[0]!, relationships);
      if (reply.replyText !== event.text || reply.channel !== event.channel) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
      applyCharacterMovements(run, reply.effects);
    } else if (event.type === "story.event") {
      const effects = storyEventEffects(story, event);
      movementIds = movementCharacterIds(effects);
      applyCharacterMovements(run, effects);
    } else if (event.type === "character.moved") {
      if (
        event.from !== run.characterLocations[event.actorId] ||
        !story.loadedLocation(event.from)?.exits.includes(event.to)
      ) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
      run.characterLocations[event.actorId] = event.to;
    } else if (
      event.type === "director.relocated" ||
      event.type === "schedule.relocated"
    ) {
      if (event.from !== run.characterLocations[event.actorId]) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
      run.characterLocations[event.actorId] = event.to;
    } else if (event.type === "character.waited") {
      if (event.locationId !== run.characterLocations[event.actorId]) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
    } else if (event.type === "npc.interaction") {
      const minActors = event.kind === "activity" ? 1 : 2;
      if (
        event.actorIds.length < minActors ||
        new Set(event.actorIds).size !== event.actorIds.length ||
        ((event.allowSecrets === true || event.eavesdropped === true) &&
          event.kind !== "memory_exchange")
      ) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
      for (const actorId of event.actorIds) {
        if (run.characterLocations[actorId] !== event.locationId) {
          throw new Error("INVALID_PERCEPTION_MEMORY");
        }
      }
    }
    memories.push(
      ...stagePerceptions(
        turn,
        event,
        canonicalEventWitnesses(
          story,
          beforeRun,
          event,
          run,
          movementIds,
        ),
      ),
    );
    if (event.type === "item.changed" && event.action === "use") {
      relationships ??= loadPlayerRelationships(db, runId);
      applyCharacterMovements(run, itemUseEffects(story, relationships, run, event));
    }
  }

  const projectedLocations = Object.fromEntries(
    projection.characters.map(({ characterId, locationId }) => [
      characterId,
      locationId,
    ]),
  );
  if (
    run.currentLocationId !== projection.currentLocationId ||
    !isDeepStrictEqual(run.characterLocations, projectedLocations)
  ) {
    throw new Error("INVALID_PERCEPTION_MEMORY");
  }
  return memories;
}

function validateProjectionMemories(
  db: Database,
  runId: string,
  expectedTurn: number,
  resultEvents: WorldEvent[],
  projection: TurnCommitProjection,
  story: StoryRepository,
  storedCharacters: Array<{
    character_id: string;
    location_id: string;
    initialized: number;
  }>,
  characters: Set<string>,
  locationIds: Set<string>,
): void {
  const resultEventsById = new Map(
    resultEvents.map((event) => [event.id, event]),
  );
  const projectionByCharacter = new Map(
    projection.characters.map((character) => [
      character.characterId,
      character,
    ]),
  );
  const expectedInitialMemories: MemoryRecord[] = [];
  for (const stored of storedCharacters) {
    const projected = projectionByCharacter.get(stored.character_id)!;
    if (stored.initialized === 1 && !projected.initialized) {
      throw new Error("INVALID_CHARACTER_INITIALIZATION");
    }
    if (stored.initialized === 0 && projected.initialized) {
      const definition = story.loadedCharacter(stored.character_id);
      if (!definition) throw new Error("INVALID_INITIAL_MEMORY");
      expectedInitialMemories.push(
        ...previewCharacterInitialization(
          db,
          runId,
          stored.character_id,
          definition,
        ).memories,
      );
    }
  }

  const initialMemories: MemoryRecord[] = [];
  const perceptions: MemoryRecord[] = [];
  const perceptionKeys = new Set<string>();
  const beliefs: MemoryRecord[] = [];
  const memoryIds = projection.memories.map(({ id }) => id);
  if (new Set(memoryIds).size !== memoryIds.length) {
    throw new Error("DUPLICATE_MEMORY");
  }
  for (const memory of projection.memories) {
    if (!characters.has(memory.characterId)) {
      throw new Error("CHARACTER_NOT_FOUND");
    }
    if (
      memory.sourceCharacterId &&
      !characters.has(memory.sourceCharacterId)
    ) {
      throw new Error("MEMORY_SOURCE_NOT_FOUND");
    }
    if (!locationIds.has(memory.locationId)) throw new Error("UNKNOWN_LOCATION");
    const initial =
      memory.turn === 0 ||
      memory.id.startsWith("initial:") ||
      memory.eventId.startsWith("initial:");
    if (initial) {
      initialMemories.push(memory);
      continue;
    }
    if (memory.turn !== expectedTurn + 1) {
      throw new Error("INVALID_MEMORY_TURN");
    }
    if (!resultEventsById.has(memory.eventId)) {
      throw new Error("MEMORY_EVENT_NOT_FOUND");
    }
    const perceptionId = `${memory.eventId}:memory:${memory.characterId}`;
    const beliefId = `${runId}:${expectedTurn + 1}:belief:${memory.characterId}`;
    if (memory.id === perceptionId) {
      const event = resultEventsById.get(memory.eventId)!;
      const hearsay =
        event.type === "character.spoke" &&
        event.channel === "local" &&
        event.actorId !== memory.characterId;
      if (
        hearsay
          ? memory.kind !== "hearsay" ||
            memory.sourceCharacterId !== event.actorId
          : memory.kind === "hearsay" || memory.sourceCharacterId !== undefined
      ) {
        throw new Error("INVALID_PERCEPTION_MEMORY");
      }
      perceptions.push(memory);
      perceptionKeys.add(`${memory.characterId}\0${memory.eventId}`);
      continue;
    }
    if (memory.id === beliefId) {
      const projected = projectionByCharacter.get(memory.characterId)!;
      if (
        (memory.kind !== "experienced" && memory.kind !== "inference") ||
        memory.sourceCharacterId ||
        memory.locationId !== projected.locationId
      ) {
        throw new Error("INVALID_BELIEF_MEMORY");
      }
      beliefs.push(memory);
      continue;
    }
    throw new Error("INVALID_MEMORY_ID");
  }

  const sortMemories = (memories: MemoryRecord[]) =>
    [...memories].sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    );
  if (
    !isDeepStrictEqual(
      sortMemories(initialMemories),
      sortMemories(expectedInitialMemories),
    )
  ) {
    throw new Error("INVALID_INITIAL_MEMORY");
  }
  if (
    !isDeepStrictEqual(
      sortMemories(perceptions),
      sortMemories(
        reconstructPerceptions(
          db,
          runId,
          expectedTurn + 1,
          resultEvents,
          projection,
          story,
        ),
      ),
    )
  ) {
    throw new Error("INVALID_PERCEPTION_MEMORY");
  }
  for (const belief of beliefs) {
    if (!perceptionKeys.has(`${belief.characterId}\0${belief.eventId}`)) {
      throw new Error("INVALID_BELIEF_MEMORY");
    }
  }
}

function validateProjectionAuthority(
  db: Database,
  runId: string,
  expectedTurn: number,
  result: TurnResult,
  projection: TurnCommitProjection,
  story: StoryRepository,
): void {
  const run = db
    .query<
      { story_id: string; story_version: string; ending_id: string | null },
      [string]
    >(
      "SELECT story_id, story_version, ending_id FROM runs WHERE id = ?",
    )
    .get(runId);
  if (!run) throw new Error("RUN_NOT_FOUND");
  if (run.ending_id !== null) throw new Error("GAME_ALREADY_ENDED");
  if (
    run.story_id !== story.manifest.id ||
    run.story_version !== story.manifest.version
  ) {
    throw new Error("STORY_MISMATCH");
  }
  const locationIds = new Set(story.worldIndex.locations.map(({ id }) => id));
  const phaseIds = new Set(story.storyIndex.phases.map(({ id }) => id));
  const endingIds = new Set(story.storyIndex.endings.map(({ id }) => id));
  const beatIds = new Set(story.storyIndex.beats.map(({ id }) => id));
  const eventIds = new Set(story.storyIndex.events.map(({ id }) => id));
  const recoveryGoalIds = new Set(
    story.storyIndex.recoveryGoals.map(({ goalId }) => goalId),
  );
  const storyCharacterIds = story.characterIndex.characters.map(({ id }) => id);
  const storyItemIds = story.manifest.initialItemHolders.map(
    ({ itemId }) => itemId,
  );
  const storedCharacters = db
    .query<
      {
        character_id: string;
        location_id: string;
        initialized: number;
      },
      [string]
    >(
      "SELECT character_id, location_id, initialized FROM characters WHERE run_id = ?",
    )
    .all(runId);
  const storedItemIds = db
    .query<{ item_id: string }, [string]>(
      "SELECT item_id FROM items WHERE run_id = ?",
    )
    .all(runId)
    .map(({ item_id }) => item_id);
  exactIds(
    storedCharacters.map(({ character_id }) => character_id),
    storyCharacterIds,
    "STORY_CHARACTER_SET_MISMATCH",
    "STORY_CHARACTER_SET_MISMATCH",
  );
  exactIds(
    storedItemIds,
    storyItemIds,
    "STORY_ITEM_SET_MISMATCH",
    "STORY_ITEM_SET_MISMATCH",
  );
  const characters = new Set(storyCharacterIds);
  const items = new Set(storyItemIds);
  if (!locationIds.has(projection.currentLocationId)) {
    throw new Error("UNKNOWN_LOCATION");
  }
  if (!phaseIds.has(projection.phaseId)) throw new Error("UNKNOWN_PHASE");
  if (projection.endingId && !endingIds.has(projection.endingId)) {
    throw new Error("UNKNOWN_ENDING");
  }
  if (projection.endingId) {
    const ending = story.storyIndex.endings.find(
      ({ id }) => id === projection.endingId,
    )!;
    const completedBeatIds = new Set(
      db
        .query<{ discovery_id: string }, [string]>(
          "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'beat'",
        )
        .all(runId)
        .map(({ discovery_id }) => discovery_id),
    );
    for (const discovery of projection.discoveries) {
      if (discovery.kind === "beat") completedBeatIds.add(discovery.id);
    }
    if (
      !ending.requiresBeatIds.every((id) => completedBeatIds.has(id))
    ) {
      throw new Error("ENDING_REQUIREMENTS_NOT_MET");
    }
  }
  exactIds(
    projection.characters.map(({ characterId }) => characterId),
    storyCharacterIds,
    "DUPLICATE_CHARACTER_PROJECTION",
    "INCOMPLETE_CHARACTER_PROJECTION",
  );
  exactIds(
    projection.items.map(({ itemId }) => itemId),
    storyItemIds,
    "DUPLICATE_ITEM_PROJECTION",
    "INCOMPLETE_ITEM_PROJECTION",
  );
  for (const character of projection.characters) {
    if (!locationIds.has(character.locationId)) throw new Error("UNKNOWN_LOCATION");
  }
  for (const item of projection.items) {
    if (item.holder.type === "location" && !locationIds.has(item.holder.id)) {
      throw new Error("UNKNOWN_LOCATION");
    }
    if (item.holder.type === "character" && !characters.has(item.holder.id)) {
      throw new Error("CHARACTER_NOT_FOUND");
    }
    if (item.holder.type === "player" && item.holder.id !== "player") {
      throw new Error("INVALID_ITEM_HOLDER");
    }
  }
  for (const goalId of Object.keys(projection.recoveryCounts)) {
    if (!recoveryGoalIds.has(goalId)) throw new Error("UNKNOWN_RECOVERY_GOAL");
  }
  const existingPages = new Set(
    db
      .query<{ discovery_id: string }, [string]>(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'page'",
      )
      .all(runId)
      .map(({ discovery_id }) => discovery_id),
  );
  const loadedPageIds = new Set([
    ...(story.loadedPhoneIndex()?.pages.map(({ id }) => id) ?? []),
    ...story.loadedItemArchivePageIds(),
  ]);
  for (const discovery of projection.discoveries) {
    const known =
      discovery.kind === "location"
        ? locationIds.has(discovery.id)
        : discovery.kind === "beat"
          ? beatIds.has(discovery.id)
          : discovery.kind === "event"
            ? eventIds.has(discovery.id)
            : existingPages.has(discovery.id) || loadedPageIds.has(discovery.id);
    if (!known) throw new Error("UNKNOWN_DISCOVERY");
  }
  const eventIdsInResult = result.events.map(({ id }) => id);
  if (new Set(eventIdsInResult).size !== eventIdsInResult.length) {
    throw new Error("DUPLICATE_WORLD_EVENT");
  }
  let randomEventCount = 0;
  for (const event of result.events) {
    if (event.type === "player.moved") {
      if (!locationIds.has(event.from) || !locationIds.has(event.to)) {
        throw new Error("UNKNOWN_LOCATION");
      }
    } else if (event.type === "player.spoke") {
      if (!characters.has(event.characterId)) throw new Error("CHARACTER_NOT_FOUND");
    } else if (event.type === "player.inspected") {
      if (
        !locationIds.has(event.targetId) &&
        !characters.has(event.targetId) &&
        !items.has(event.targetId)
      ) {
        throw new Error("UNKNOWN_EVENT_TARGET");
      }
    } else if (event.type === "player.waited") {
      if (!locationIds.has(event.locationId)) throw new Error("UNKNOWN_LOCATION");
    } else if (event.type === "item.changed") {
      if (!items.has(event.itemId)) throw new Error("ITEM_NOT_FOUND");
      if (event.actorId !== "player" && !characters.has(event.actorId)) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
    } else if (event.type === "phone.used") {
      if (
        event.action !== "search" &&
        !characters.has(event.target)
      ) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
    } else if (event.type === "item.device_used") {
      if (!items.has(event.itemId)) throw new Error("ITEM_NOT_FOUND");
      if (
        event.action !== "search" &&
        !characters.has(event.target)
      ) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
    } else if (event.type === "character.waited") {
      if (!characters.has(event.actorId)) throw new Error("CHARACTER_NOT_FOUND");
      if (!locationIds.has(event.locationId)) throw new Error("UNKNOWN_LOCATION");
    } else if (
      event.type === "character.moved" ||
      event.type === "director.relocated" ||
      event.type === "schedule.relocated"
    ) {
      if (!characters.has(event.actorId)) throw new Error("CHARACTER_NOT_FOUND");
      if (!locationIds.has(event.from) || !locationIds.has(event.to)) {
        throw new Error("UNKNOWN_LOCATION");
      }
    } else if (event.type === "character.spoke") {
      if (!characters.has(event.actorId)) throw new Error("CHARACTER_NOT_FOUND");
    } else if (event.type === "npc.interaction") {
      if (!locationIds.has(event.locationId)) throw new Error("UNKNOWN_LOCATION");
      if (event.actorIds.some((id) => !characters.has(id))) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
    } else {
      if (!locationIds.has(event.locationId)) throw new Error("UNKNOWN_LOCATION");
      if (event.actorIds.some((id) => !characters.has(id))) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
      validateStoryEventAuthority(
        event,
        runId,
        expectedTurn + 1,
        projection,
        story,
      );
      if (
        event.source === "event" &&
        story.storyIndex.events.find(({ id }) => id === event.eventId)?.trigger
          ?.type === "random"
      ) {
        randomEventCount += 1;
      }
    }
  }
  if (randomEventCount > 1) throw new Error("MULTIPLE_RANDOM_EVENTS");
  const currentRandomState = loadRunRandomState(db, runId);
  if (currentRandomState.seed !== projection.randomState.seed) {
    throw new Error("RANDOM_SEED_MISMATCH");
  }
  if (randomEventCount > UINT32_MAX - currentRandomState.cursor) {
    throw new Error("RANDOM_CURSOR_EXHAUSTED");
  }
  if (
    projection.randomState.cursor !==
    currentRandomState.cursor + randomEventCount
  ) {
    throw new Error("RANDOM_CURSOR_MISMATCH");
  }
  validateProjectionMemories(
    db,
    runId,
    expectedTurn,
    result.events,
    projection,
    story,
    storedCharacters,
    characters,
    locationIds,
  );
}

export interface TurnCommitProjection {
  currentLocationId: string;
  phaseId: string;
  endingId?: string;
  flags: Record<string, boolean>;
  stagnationCount: number;
  recoveryCounts: Record<string, number>;
  lastDirectorLogSeq?: number;
  actionsSinceDirector?: number;
  directorNotes?: string;
  randomState: RunRandomState;
  characters: Array<CharacterState & { initialized: boolean }>;
  items: Array<{
    itemId: string;
    holder: { type: "player" | "location" | "character"; id: string };
    state: Record<string, string | number | boolean>;
  }>;
  discoveries: Array<{ kind: "location" | "beat" | "event" | "page"; id: string }>;
  memories: MemoryRecord[];
  worldLogEntry?: {
    actionType: string;
    locationId: string;
    summary: string;
    details?: Record<string, unknown>;
  };
  characterDirections?: CharacterDirection[];
  entityLedgerUpdates?: EntityLedgerEntry[];
}

function collectEntityNameMap(story?: StoryRepository): Map<string, string> {
  const names = new Map<string, string>();
  if (!story) return names;
  names.set(story.manifest.protagonist.id, story.manifest.protagonist.name);
  for (const loc of story.worldIndex.locations) {
    names.set(loc.id, loc.name);
  }
  for (const item of story.loadedItems() ?? []) {
    names.set(item.id, item.name);
  }
  for (const entry of story.characterIndex.characters) {
    const loaded = story.loadedCharacter(entry.id);
    if (loaded) names.set(entry.id, loaded.name);
  }
  return names;
}

function commitProjection(
  db: Database,
  runId: string,
  projection: TurnCommitProjection,
  story?: StoryRepository,
): void {
  requireId(projection.currentLocationId, "LOCATION_ID_REQUIRED");
  requireId(projection.phaseId, "PHASE_ID_REQUIRED");
  if (
    !Number.isInteger(projection.stagnationCount) ||
    projection.stagnationCount < 0
  ) {
    throw new Error("INVALID_STAGNATION_COUNT");
  }
  parseBooleanRecord(JSON.stringify(projection.flags), "INVALID_RUN_FLAGS");
  parseCountRecord(JSON.stringify(projection.recoveryCounts));

  const updateCharacter = db.query(
    "UPDATE characters SET location_id = ?, initialized = ?, state_json = ? WHERE run_id = ? AND character_id = ?",
  );
  for (const character of projection.characters) {
    const update = updateCharacter.run(
      character.locationId,
      character.initialized ? 1 : 0,
      JSON.stringify(character.values),
      runId,
      character.characterId,
    );
    if (update.changes !== 1) throw new Error("CHARACTER_NOT_FOUND");
  }

  const updateItem = db.query(
    "UPDATE items SET holder_type = ?, holder_id = ?, state_json = ? WHERE run_id = ? AND item_id = ?",
  );
  for (const item of projection.items) {
    const update = updateItem.run(
      item.holder.type,
      item.holder.id,
      JSON.stringify(item.state),
      runId,
      item.itemId,
    );
    if (update.changes !== 1) throw new Error("ITEM_NOT_FOUND");
  }

  const insertDiscovery = db.query(
    "INSERT OR IGNORE INTO discoveries (run_id, kind, discovery_id) VALUES (?, ?, ?)",
  );
  for (const discovery of projection.discoveries) {
    insertDiscovery.run(runId, discovery.kind, discovery.id);
  }

  const findCharacter = db.query(
    "SELECT 1 FROM characters WHERE run_id = ? AND character_id = ?",
  );
  const insertMemory = db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility, pinned, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertTag = db.query(
    "INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)",
  );
  const entityNames = collectEntityNameMap(story);
  for (const memory of projection.memories) {
    if (!findCharacter.get(runId, memory.characterId)) {
      throw new Error("CHARACTER_NOT_FOUND");
    }
    insertMemory.run(
      memory.id,
      runId,
      memory.characterId,
      memory.eventId,
      memory.kind,
      memory.sourceCharacterId ?? null,
      memory.turn,
      memory.locationId,
      memory.summary,
      memory.importance,
      memory.credibility,
      memory.pinned ? 1 : 0,
      memory.archived ? 1 : 0,
    );
    const uniqueTags = [...new Set(memory.tags)];
    for (const tag of uniqueTags) insertTag.run(memory.id, tag);
    const localizedNames: string[] = [];
    const locName = entityNames.get(memory.locationId);
    if (locName) localizedNames.push(locName);
    for (const tag of uniqueTags) {
      const name = entityNames.get(tag);
      if (name) localizedNames.push(name);
    }
    indexMemoryForSearch(db, {
      memoryId: memory.id,
      runId,
      characterId: memory.characterId,
      summary:
        localizedNames.length > 0
          ? `${memory.summary} ${localizedNames.join(" ")}`
          : memory.summary,
      tags: uniqueTags,
    });
  }

  if (projection.characterDirections && projection.characterDirections.length > 0) {
    const upsertDirection = db.query(
      `INSERT INTO character_directions
        (run_id, character_id, objective, guidance, issued_turn, expires_at_turn)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, character_id) DO UPDATE SET
         objective = excluded.objective,
         guidance = excluded.guidance,
         issued_turn = excluded.issued_turn,
         expires_at_turn = excluded.expires_at_turn`,
    );
    for (const direction of projection.characterDirections) {
      if (!findCharacter.get(runId, direction.characterId)) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
      upsertDirection.run(
        runId,
        direction.characterId,
        direction.objective,
        direction.guidance,
        direction.issuedTurn,
        direction.expiresAtTurn,
      );
    }
  }

  if (projection.entityLedgerUpdates && projection.entityLedgerUpdates.length > 0) {
    const upsertLedger = db.query(
      `INSERT INTO entity_ledger
        (run_id, character_id, entity_id, stance, trust, suspicion, known_facts_json, updated_turn)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, character_id, entity_id) DO UPDATE SET
         stance = excluded.stance,
         trust = excluded.trust,
         suspicion = excluded.suspicion,
         known_facts_json = excluded.known_facts_json,
         updated_turn = excluded.updated_turn`,
    );
    for (const entry of projection.entityLedgerUpdates) {
      if (!findCharacter.get(runId, entry.characterId)) {
        throw new Error("CHARACTER_NOT_FOUND");
      }
      const trust = Math.max(-10, Math.min(10, Math.trunc(entry.trust ?? 0)));
      const suspicion = Math.max(0, Math.min(10, Math.trunc(entry.suspicion ?? 0)));
      upsertLedger.run(
        runId,
        entry.characterId,
        entry.entityId,
        entry.stance,
        trust,
        suspicion,
        JSON.stringify([...new Set(entry.knownFacts)].slice(-8)),
        entry.updatedTurn,
      );
    }
  }
}
