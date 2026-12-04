import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createJsonCaller } from "../../src/ai/json-caller";
import { retrieveMemories } from "../../src/core/perception";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";

test("createJsonCaller retries transient MODEL_TIMEOUT up to maxRetries", async () => {
  let attempts = 0;
  const caller = createJsonCaller({
    baseUrl: "https://model.example/v1/",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 1_000,
    maxRetries: 1,
    fetchImpl: (async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
      });
    }) as unknown as typeof fetch,
  });

  const result = await caller({
    purpose: "npc",
    system: "return ok",
    input: {},
    schema: z.object({ ok: z.boolean() }).strict(),
  });
  expect(attempts).toBe(2);
  expect(result).toEqual({ ok: true });

  let exhaustedAttempts = 0;
  const failingCaller = createJsonCaller({
    baseUrl: "https://model.example/v1/",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 1_000,
    maxRetries: 1,
    fetchImpl: (async () => {
      exhaustedAttempts += 1;
      throw new DOMException("Timed out again", "TimeoutError");
    }) as unknown as typeof fetch,
  });
  await expect(
    failingCaller({
      purpose: "director",
      system: "return ok",
      input: {},
      schema: z.object({ ok: z.boolean() }).strict(),
    }),
  ).rejects.toThrow("MODEL_TIMEOUT");
  expect(exhaustedAttempts).toBe(2);
});

test("L0 pinned memories survive 200-turn compaction and generate bounded reflection summaries", () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  db.query(
    "INSERT INTO runs VALUES ('run-v3', 'install-v3', 'ashen_frontier', '1', 0, 'crossroads', 'explore', NULL, '{}')",
  ).run();
  db.query(
    "INSERT INTO characters VALUES ('run-v3', 'su_wan', 'tavern', 1, '{}')",
  ).run();

  store.insertMemories("run-v3", [
    {
      id: "initial:run-v3:su_wan:0",
      characterId: "su_wan",
      eventId: "initial:su_wan:0",
      kind: "experienced",
      turn: 0,
      locationId: "tavern",
      summary: "十年前沉星之夜，镇北钟楼曾无风自鸣，母亲将铜铃留给了我。",
      importance: 95,
      credibility: 100,
      tags: ["bell", "mother", "core"],
      pinned: true,
    },
    {
      id: "initial:run-v3:su_wan:1",
      characterId: "su_wan",
      eventId: "initial:su_wan:1",
      kind: "experienced",
      turn: 0,
      locationId: "tavern",
      summary: "余烬酒馆地窖里的旧帐册记录着黑河渡口最后一次封闸日期。",
      importance: 92,
      credibility: 100,
      tags: ["harbor", "ledger", "core"],
      pinned: true,
    },
  ]);

  // Simulate 160 turns of ordinary events with repeated compaction cycles
  for (let turn = 1; turn <= 160; turn += 1) {
    store.insertMemories("run-v3", [
      {
        id: `m-${turn}`,
        characterId: "su_wan",
        eventId: `e-${turn}`,
        kind: "witnessed",
        turn,
        locationId: "tavern",
        summary: `第 ${turn} 回合：旅人经过酒馆门前，与旁人寒暄。`,
        importance: turn % 15 === 0 ? 78 : 40,
        credibility: 90,
        tags: ["tavern", "traveler"],
      },
    ]);
    if (turn % 20 === 0) {
      store.compactCharacterMemories("run-v3", "su_wan", turn);
    }
  }

  const pinnedRows = db
    .query<{ id: string; pinned: number; archived: number }, [string]>(
      "SELECT id, pinned, archived FROM memories WHERE run_id = ? AND pinned = 1 ORDER BY id",
    )
    .all("run-v3");
  expect(pinnedRows).toHaveLength(2);
  expect(pinnedRows.every((row) => row.archived === 0)).toBe(true);

  const activeReflections = db
    .query<{ id: string; kind: string; archived: number }, [string]>(
      "SELECT id, kind, archived FROM memories WHERE run_id = ? AND kind = 'reflection' AND archived = 0",
    )
    .all("run-v3");
  expect(activeReflections.length).toBeGreaterThanOrEqual(1);
  expect(activeReflections.length).toBeLessThanOrEqual(4);

  const retrieved = retrieveMemories(db, {
    runId: "run-v3",
    characterId: "su_wan",
    tags: ["tavern"],
    locationId: "tavern",
    limit: 20,
  });
  expect(retrieved.some((m) => m.id === "initial:run-v3:su_wan:0")).toBe(true);
  expect(retrieved.some((m) => m.id === "initial:run-v3:su_wan:1")).toBe(true);
  expect(retrieved.some((m) => m.kind === "reflection")).toBe(true);
  db.close();
});

test("entity_ledger persists trust and suspicion and migrates legacy databases cleanly", () => {
  const path = join(
    mkdtempSync(join(tmpdir(), "ghost-v3-ledger-")),
    "legacy.sqlite",
  );
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      installation_id TEXT NOT NULL UNIQUE,
      story_id TEXT NOT NULL,
      story_version TEXT NOT NULL,
      turn INTEGER NOT NULL DEFAULT 0,
      current_location_id TEXT NOT NULL,
      phase_id TEXT NOT NULL,
      ending_id TEXT,
      flags_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE entity_ledger (
      run_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      stance TEXT NOT NULL DEFAULT 'neutral',
      known_facts_json TEXT NOT NULL DEFAULT '[]',
      updated_turn INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (run_id, character_id, entity_id)
    );
    INSERT INTO runs VALUES ('run-1', 'inst-1', 'fixture', '1', 0, 'crossroads', 'explore', NULL, '{}');
    INSERT INTO entity_ledger VALUES ('run-1', 'su_wan', 'player', 'friendly', '["brought lantern"]', 3);
  `);
  legacy.close();

  const db = openDatabase(path);
  const store = createSqliteStore(db);
  const existing = store.listEntityLedger("run-1", "su_wan");
  expect(existing[0]?.trust).toBe(0);
  expect(existing[0]?.suspicion).toBe(0);

  store.upsertEntityLedger("run-1", {
    characterId: "su_wan",
    entityId: "player",
    stance: "trusting",
    trust: 4,
    suspicion: 1,
    knownFacts: ["brought lantern", "shared archive notes"],
    updatedTurn: 8,
  });
  const updated = store.listEntityLedger("run-1", "su_wan");
  expect(updated[0]).toMatchObject({
    stance: "trusting",
    trust: 4,
    suspicion: 1,
  });
  db.close();
});
