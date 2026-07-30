import type { Database } from "bun:sqlite";
import { z } from "zod";

import type { RunSnapshot, TurnResult } from "../contracts";
import type { StoryRepository } from "../story/repository";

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
  PhoneUsedEventSchema,
  z
    .object({
      id: z.string(),
      type: z.literal("story.event"),
      eventId: z.string(),
      actorIds: z.array(z.string()),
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

function requireId(value: string, code: string): void {
  if (value.trim().length === 0) throw new Error(code);
}

function parseTurnResult(value: unknown): TurnResult {
  const result = TurnResultSchema.safeParse(value);
  if (!result.success) throw new Error("INVALID_TURN_RESULT");
  return result.data;
}

function snapshot(db: Database, row: RunRow): RunSnapshot {
  const flags = JSON.parse(row.flags_json) as unknown;
  if (
    flags === null ||
    Array.isArray(flags) ||
    typeof flags !== "object" ||
    Object.values(flags).some((value) => typeof value !== "boolean")
  ) {
    throw new Error("INVALID_RUN_FLAGS");
  }
  return {
    id: row.id,
    installationId: row.installation_id,
    storyId: row.story_id,
    storyVersion: row.story_version,
    turn: row.turn,
    currentLocationId: row.current_location_id,
    phaseId: row.phase_id,
    ...(row.ending_id === null ? {} : { endingId: row.ending_id }),
    flags: flags as Record<string, boolean>,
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

export function loadRun(db: Database, runId: string): RunSnapshot {
  requireId(runId, "RUN_ID_REQUIRED");
  const row = db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(runId);
  if (!row) throw new Error("RUN_NOT_FOUND");
  return snapshot(db, row);
}

function createRun(db: Database, installationId: string, story: StoryRepository): RunSnapshot {
  const id = crypto.randomUUID();
  const manifest = story.manifest;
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
  const insertCharacter = db.query(
    "INSERT INTO characters (run_id, character_id, location_id, initialized) VALUES (?, ?, ?, 0)",
  );
  for (const character of story.characterIndex.characters) {
    insertCharacter.run(id, character.id, character.initialLocationId);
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
): Promise<RunSnapshot> {
  requireId(installationId, "INSTALLATION_ID_REQUIRED");
  return db
    .transaction(() => {
      const existing = db
        .query<{ id: string; story_id: string; story_version: string }, [string]>(
          "SELECT id, story_id, story_version FROM runs WHERE installation_id = ?",
        )
        .get(installationId);
      if (!existing) return createRun(db, installationId, story);
      if (
        existing.story_id !== story.manifest.id ||
        existing.story_version !== story.manifest.version
      ) {
        throw new Error("STORY_MISMATCH");
      }
      return loadRun(db, existing.id);
    })
    .immediate();
}

export async function restartRun(
  db: Database,
  installationId: string,
  story: StoryRepository,
): Promise<RunSnapshot> {
  requireId(installationId, "INSTALLATION_ID_REQUIRED");
  return db
    .transaction(() => {
      db.query("DELETE FROM runs WHERE installation_id = ?").run(installationId);
      return createRun(db, installationId, story);
    })
    .immediate();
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
  db.transaction(() => {
    const current = db
      .query<{ initialized: number; location_id: string }, [string, string]>(
        "SELECT initialized, location_id FROM characters WHERE run_id = ? AND character_id = ?",
      )
      .get(runId, characterId);
    if (!current) throw new Error("CHARACTER_NOT_FOUND");
    if (current.initialized === 1) return;

    const insertMemory = db.query(
      "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance) VALUES (?, ?, ?, ?, 'experienced', NULL, 0, ?, ?, ?)",
    );
    const insertTag = db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)");
    for (const [index, memory] of definition.initialMemories.entries()) {
      const memoryId = crypto.randomUUID();
      insertMemory.run(
        memoryId,
        runId,
        characterId,
        `initial:${characterId}:${index}`,
        current.location_id,
        memory.summary,
        memory.importance,
      );
      for (const tag of new Set(memory.tags)) insertTag.run(memoryId, tag);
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

export function commitTurn(
  db: Database,
  runId: string,
  requestId: string,
  expectedTurn: number,
  result: TurnResult,
): void {
  requireId(runId, "RUN_ID_REQUIRED");
  requireId(requestId, "REQUEST_ID_REQUIRED");
  if (!Number.isInteger(expectedTurn) || expectedTurn < 0) throw new Error("INVALID_EXPECTED_TURN");
  const parsedResult = parseTurnResult(result);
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
    if (parsedResult.turn !== expectedTurn + 1) throw new Error("RESULT_TURN_MISMATCH");
    const update = db
      .query("UPDATE runs SET turn = turn + 1 WHERE id = ? AND turn = ?")
      .run(runId, expectedTurn);
    if (update.changes !== 1) throw new Error("TURN_CONFLICT");
    db.query(
      "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, ?, ?)",
    ).run(runId, requestId, resultJson);
  }).immediate();
}
