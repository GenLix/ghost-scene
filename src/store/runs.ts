import type { Database } from "bun:sqlite";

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

function requireId(value: string, code: string): void {
  if (value.trim().length === 0) throw new Error(code);
}

function snapshot(row: RunRow): RunSnapshot {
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
  };
}

export function loadRun(db: Database, runId: string): RunSnapshot {
  requireId(runId, "RUN_ID_REQUIRED");
  const row = db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(runId);
  if (!row) throw new Error("RUN_NOT_FOUND");
  return snapshot(row);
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
        .query<{ id: string }, [string]>("SELECT id FROM runs WHERE installation_id = ?")
        .get(installationId);
      return existing ? loadRun(db, existing.id) : createRun(db, installationId, story);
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
  const result = JSON.parse(row.result_json) as TurnResult;
  if (
    !Number.isInteger(result.turn) ||
    !Array.isArray(result.narrative) ||
    !result.narrative.every((line) => typeof line === "string") ||
    !Array.isArray(result.events)
  ) {
    throw new Error("INVALID_TURN_RESULT");
  }
  return result;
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
  const resultJson = JSON.stringify(result);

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
    if (result.turn !== expectedTurn + 1) throw new Error("RESULT_TURN_MISMATCH");
    const update = db
      .query("UPDATE runs SET turn = turn + 1 WHERE id = ? AND turn = ?")
      .run(runId, expectedTurn);
    if (update.changes !== 1) throw new Error("TURN_CONFLICT");
    db.query(
      "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, ?, ?)",
    ).run(runId, requestId, resultJson);
  }).immediate();
}
