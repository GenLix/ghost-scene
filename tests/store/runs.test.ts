import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";

import type { TurnResult } from "../../src/contracts";
import { StoryRepository } from "../../src/story/repository";
import { openDatabase } from "../../src/store/database";
import {
  beginRequest,
  commitTurn,
  getOrCreateRun,
  loadCommittedRequest,
  loadRun,
  restartRun,
} from "../../src/store/runs";

async function fixture() {
  return {
    story: await StoryRepository.open("stories/fixture"),
    db: openDatabase(":memory:"),
  };
}

function childRowCounts(db: Database, runId: string): Record<string, number> {
  return Object.fromEntries(
    ["characters", "memories", "items", "turn_requests", "discoveries"].map((table) => [
      table,
      Number(
        db
          .query<{ count: number }, [string]>(
            `SELECT count(*) AS count FROM ${table} WHERE run_id = ?`,
          )
          .get(runId)?.count ?? 0,
      ),
    ]),
  );
}

test("reuses one active run and seeds compact character state without loading chunks", async () => {
  const { story, db } = await fixture();
  const traceBefore = story.readTrace();

  const first = await getOrCreateRun(db, "install-a", story);
  const second = await getOrCreateRun(db, "install-a", story);

  expect(second).toEqual(first);
  expect(
    db
      .query(
        "SELECT character_id, location_id, initialized FROM characters WHERE run_id = ? ORDER BY character_id",
      )
      .all(first.id),
  ).toEqual([
    { character_id: "chief", location_id: "village_gate", initialized: 0 },
    { character_id: "lin_qiu", location_id: "village_gate", initialized: 0 },
  ]);
  expect(
    db
      .query(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'location' ORDER BY discovery_id",
      )
      .all(first.id),
  ).toEqual([{ discovery_id: "village_gate" }]);
  expect(story.readTrace()).toEqual(traceBefore);
  expect(
    db.query("SELECT count(*) AS count FROM runs WHERE installation_id = ?").get("install-a"),
  ).toEqual({ count: 1 });
});

test("restart atomically replaces the run and cascades all old world state", async () => {
  const { story, db } = await fixture();
  const old = await getOrCreateRun(db, "install-a", story);
  const memoryId = crypto.randomUUID();
  db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
  ).run(
    memoryId,
    old.id,
    "lin_qiu",
    "extra",
    "experienced",
    4,
    "village_gate",
    "temporary",
    10,
  );
  db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)").run(memoryId, "temporary");
  db.query(
    "INSERT INTO items (run_id, item_id, holder_type, holder_id, state_json) VALUES (?, 'rope', 'player', 'player', '{}')",
  ).run(old.id);
  db.query(
    "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, 'old-request', ?)",
  ).run(old.id, JSON.stringify({ turn: 1, narrative: [], events: [] }));
  db.query(
    "INSERT OR IGNORE INTO discoveries (run_id, kind, discovery_id) VALUES (?, 'page', 'old-page')",
  ).run(old.id);

  const replacement = await restartRun(db, "install-a", story);

  expect(replacement.id).not.toBe(old.id);
  expect(replacement.turn).toBe(0);
  expect(childRowCounts(db, old.id)).toEqual({
    characters: 0,
    memories: 0,
    items: 0,
    turn_requests: 0,
    discoveries: 0,
  });
  expect(
    db
      .query<{ count: number }, [string]>(
        "SELECT count(*) AS count FROM memory_tags WHERE memory_id = ?",
      )
      .get(memoryId),
  ).toEqual({ count: 0 });
  expect(() => loadRun(db, old.id)).toThrow("RUN_NOT_FOUND");
  expect(loadRun(db, replacement.id)).toEqual(replacement);
});

test("request lookup is read-only and a committed request advances exactly once", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);
  const result: TurnResult = { turn: 1, narrative: ["雾更浓了。"], events: [] };

  expect(beginRequest(db, run.id, "req-1")).toBe("new");
  expect(
    db
      .query("SELECT count(*) AS count FROM turn_requests WHERE run_id = ? AND request_id = ?")
      .get(run.id, "req-1"),
  ).toEqual({ count: 0 });

  commitTurn(db, run.id, "req-1", 0, result);
  commitTurn(db, run.id, "req-1", 0, { turn: 1, narrative: ["different"], events: [] });

  expect(beginRequest(db, run.id, "req-1")).toBe("committed");
  expect(loadCommittedRequest(db, run.id, "req-1")).toEqual(result);
  expect(loadRun(db, run.id).turn).toBe(1);
});

test("turn conflicts roll back without writing a request", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);

  expect(() =>
    commitTurn(db, run.id, "stale", 1, { turn: 2, narrative: [], events: [] }),
  ).toThrow("TURN_CONFLICT");
  expect(loadRun(db, run.id).turn).toBe(0);
  expect(loadCommittedRequest(db, run.id, "stale")).toBeUndefined();
});
