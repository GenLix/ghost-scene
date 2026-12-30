import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WorldEvent } from "../../src/contracts";
import {
  recordHearsay,
  recordPerceptions,
  retrieveMemories,
  stagePerceptions,
} from "../../src/core/perception";
import { StoryRepository } from "../../src/story/repository";
import { indexMemoryForSearch, openDatabase } from "../../src/store/database";
import { ensureCharacterInitialized, getOrCreateRun } from "../../src/store/runs";

function seedRunRows(
  db: Database,
  input: { runId: string; characterIds: string[]; installationId?: string },
) {
  db.query("INSERT INTO runs VALUES (?, ?, 'fixture', '1', 0, 'ancestral_hall', 'opening', NULL, '{}')")
    .run(input.runId, input.installationId ?? `install-${input.runId}`);
  const insert = db.query("INSERT INTO characters VALUES (?, ?, 'ancestral_hall', 1, '{}')");
  for (const characterId of input.characterIds) insert.run(input.runId, characterId);
}

function seedMemory(
  db: Database,
  input: {
    runId: string;
    characterId: string;
    eventId: string;
    summary: string;
    tags: string[];
    turn?: number;
    importance?: number;
    locationId?: string;
  },
) {
  const memoryId = crypto.randomUUID();
  db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, ?, ?, 'experienced', NULL, ?, ?, ?, ?, 100)",
  ).run(
    memoryId,
    input.runId,
    input.characterId,
    input.eventId,
    input.turn ?? 0,
    input.locationId ?? "ancestral_hall",
    input.summary,
    input.importance ?? 100,
  );
  const insertTag = db.query("INSERT INTO memory_tags VALUES (?, ?)");
  for (const tag of input.tags) insertTag.run(memoryId, tag);
  return memoryId;
}

test("experienced and hearsay perceptions carry explicit credibility", () => {
  const event: WorldEvent = {
    id: "chief-speaks",
    type: "character.spoke",
    actorId: "chief",
    text: "祠堂不能进去。",
    channel: "local",
  };

  expect(
    stagePerceptions(1, event, [
      { characterId: "chief", locationId: "village_gate" },
      { characterId: "lin_qiu", locationId: "village_gate" },
    ]).map(({ characterId, credibility }) => ({ characterId, credibility })),
  ).toEqual([
    { characterId: "chief", credibility: 100 },
    { characterId: "lin_qiu", credibility: 60 },
  ]);
});

test("opening a pre-credibility database preserves rows with a safe default", () => {
  const path = join(
    mkdtempSync(join(tmpdir(), "ghost-memory-migration-")),
    "legacy.sqlite",
  );
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_character_id TEXT,
      turn INTEGER NOT NULL,
      location_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      importance INTEGER NOT NULL
    );
    INSERT INTO memories VALUES (
      'legacy-memory', 'legacy-run', 'chief', 'legacy-event',
      'experienced', NULL, 0, 'village_gate', 'legacy summary', 80
    );
  `);
  legacy.close();

  const db = openDatabase(path);
  expect(
    db
      .query<{ name: string }, []>("PRAGMA table_info(memories)")
      .all()
      .map(({ name }) => name),
  ).toContain("credibility");
  expect(
    db
      .query<{ id: string; credibility: number }, []>(
        "SELECT id, credibility FROM memories",
      )
      .all(),
  ).toEqual([{ id: "legacy-memory", credibility: 50 }]);
  db.close();

  const reopened = openDatabase(path);
  expect(
    reopened.query("SELECT count(*) AS count FROM memories").get(),
  ).toEqual({ count: 1 });
  reopened.close();
});

test("FTS reindexing replaces tokens, clears stale terms and removes only the deleted run", () => {
  const db = openDatabase(":memory:");
  for (const runId of ["first", "second"]) {
    seedRunRows(db, { runId, characterIds: ["chief"] });
    const memoryId = seedMemory(db, {
      runId, characterId: "chief", eventId: "original", summary: "old", tags: [],
    });
    const index = (summary: string) => indexMemoryForSearch(db, {
      runId, characterId: "chief", memoryId, summary, tags: [],
    });
    index("old");
    index("updated");
    const rows = () => db.query("SELECT tokens FROM memories_fts WHERE memory_id = ?").all(memoryId);
    expect(rows()).toEqual([{ tokens: "updated" }]);
    index("!");
    expect(rows()).toEqual([]);
    index("again");
  }
  db.run("DELETE FROM runs WHERE id = 'first'");
  expect(db.query("SELECT run_id, tokens FROM memories_fts").all())
    .toEqual([{ run_id: "second", tokens: "again" }]);
  db.close();
});

test("an older search index keeps localized terms and row ownership across upgrade and reopen", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ghost-fts-")), "legacy.sqlite");
  const legacy = openDatabase(path);
  seedRunRows(legacy, { runId: "old", characterIds: ["chief"] });
  const id = seedMemory(legacy, {
    runId: "old", characterId: "chief", eventId: "clue", summary: "clue", tags: [],
  });
  legacy.exec(`
    DROP TABLE IF EXISTS memory_search_keys;
    CREATE TRIGGER IF NOT EXISTS trg_memories_fts_delete AFTER DELETE ON memories
    BEGIN DELETE FROM memories_fts WHERE memory_id = old.id; END;
  `);
  legacy.query("INSERT INTO memories_fts(rowid, memory_id, run_id, character_id, tokens) VALUES (73, ?, 'old', 'chief', 'clue 祠堂')").run(id);
  legacy.close();
  for (let open = 0; open < 2; open++) {
    const db = openDatabase(path);
    expect(db.query("SELECT rowid, tokens FROM memories_fts WHERE memories_fts MATCH '祠堂'").all())
      .toEqual([{ rowid: 73, tokens: "clue 祠堂" }]);
    if (open === 1) {
      db.run("DELETE FROM runs WHERE id = 'old'");
      expect(db.query("SELECT * FROM memories_fts").all()).toEqual([]);
    }
    db.close();
  }
});

test("a shared event creates private copies and never leaks the absent NPC secret", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["lin_qiu", "chief", "absent"] });
  seedMemory(db, {
    runId: "run-1",
    characterId: "chief",
    eventId: "secret",
    summary: "chief-only-secret",
    tags: ["secret"],
  });
  const ropeEvent: WorldEvent = {
    id: "rope-seen",
    type: "item.changed",
    actorId: "player",
    itemId: "rope",
    action: "take",
  };

  recordPerceptions(db, "run-1", 1, ropeEvent, ["lin_qiu", "chief", "lin_qiu"]);

  const lin = retrieveMemories(db, {
    runId: "run-1",
    characterId: "lin_qiu",
    tags: ["rope"],
    locationId: "ancestral_hall",
    limit: 20,
  });
  const chief = retrieveMemories(db, {
    runId: "run-1",
    characterId: "chief",
    tags: ["rope"],
    locationId: "ancestral_hall",
    limit: 20,
  });
  const copies = db
    .query<{ id: string; character_id: string }, [string, string]>(
      "SELECT id, character_id FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
    )
    .all("run-1", "rope-seen");

  expect(copies).toHaveLength(2);
  expect(copies[0]?.id).not.toBe(copies[1]?.id);
  expect(copies.map(({ character_id }) => character_id)).toEqual(["chief", "lin_qiu"]);
  expect(lin.some((memory) => memory.eventId === "rope-seen")).toBe(true);
  expect(chief.some((memory) => memory.eventId === "rope-seen")).toBe(true);
  expect(lin.some((memory) => memory.summary.includes("chief-only-secret"))).toBe(false);
});

test("perception rejects cross-run witnesses without inserting partial memories", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["lin_qiu"] });
  seedRunRows(db, { runId: "run-2", characterIds: ["chief"] });
  const event: WorldEvent = {
    id: "waited",
    type: "player.waited",
    actorId: "player",
    locationId: "ancestral_hall",
  };

  expect(() =>
    recordPerceptions(db, "run-1", 1, event, ["lin_qiu", "chief"]),
  ).toThrow("CHARACTER_NOT_FOUND");
  expect(db.query("SELECT count(*) AS count FROM memories").get()).toEqual({ count: 0 });
});

test("hearsay stores only the supplied summary and tags for the listener", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["chief", "lin_qiu"] });
  const sourceMemoryId = seedMemory(db, {
    runId: "run-1",
    characterId: "chief",
    eventId: "chief-secret",
    summary: "the complete forbidden ritual",
    tags: ["chief_only", "ritual"],
  });

  recordHearsay(
    db,
    "run-1",
    2,
    "chief",
    "lin_qiu",
    sourceMemoryId,
    "村长只说祠堂不安全。",
    ["warning"],
    37,
  );

  const heard = retrieveMemories(db, {
    runId: "run-1",
    characterId: "lin_qiu",
    tags: ["warning"],
    locationId: "ancestral_hall",
    limit: 10,
  }).find((memory) => memory.kind === "hearsay");
  expect(heard).toMatchObject({
    characterId: "lin_qiu",
    kind: "hearsay",
    sourceCharacterId: "chief",
    turn: 2,
    summary: "村长只说祠堂不安全。",
    credibility: 37,
    tags: ["warning"],
  });
  expect(heard?.summary).not.toContain("forbidden ritual");
  expect(heard?.tags).not.toContain("chief_only");
});

test("manual hearsay cannot bypass private, secret or message restrictions", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["chief", "lin_qiu"] });
  for (const tag of ["private_only", "secret", "phone.used", "phone.message",
    "phone.call", "item.device_used", "memory_exchange"]) {
    const id = seedMemory(db, {
      runId: "run-1", characterId: "chief", eventId: tag, summary: "绝密", tags: [tag],
    });
    expect(() => recordHearsay(db, "run-1", 1, "chief", "lin_qiu", id, "绝密", [], 50))
      .toThrow("MEMORY_NOT_SHAREABLE");
  }
  expect(db.query("SELECT id FROM memories WHERE character_id = 'lin_qiu'").all()).toEqual([]);
  db.close();
});

test("hearsay rejects invalid credibility before writing", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["chief", "lin_qiu"] });
  const sourceMemoryId = seedMemory(db, {
    runId: "run-1",
    characterId: "chief",
    eventId: "source",
    summary: "source",
    tags: ["source"],
  });

  for (const credibility of [-1, 101, 1.5]) {
    expect(() =>
      recordHearsay(
        db,
        "run-1",
        1,
        "chief",
        "lin_qiu",
        sourceMemoryId,
        "summary",
        ["warning"],
        credibility,
      ),
    ).toThrow("INVALID_MEMORY_CREDIBILITY");
  }
  expect(
    db.query("SELECT count(*) AS count FROM memories WHERE kind = 'hearsay'").get(),
  ).toEqual({ count: 0 });
});

test("hearsay validates source ownership and run before writing", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["chief", "lin_qiu"] });
  seedRunRows(db, { runId: "run-2", characterIds: ["chief", "lin_qiu"] });
  const wrongOwner = seedMemory(db, {
    runId: "run-1",
    characterId: "lin_qiu",
    eventId: "private",
    summary: "private",
    tags: ["private"],
  });
  const wrongRun = seedMemory(db, {
    runId: "run-2",
    characterId: "chief",
    eventId: "other-run",
    summary: "other run",
    tags: ["private"],
  });

  expect(() =>
    recordHearsay(
      db,
      "run-1",
      1,
      "chief",
      "lin_qiu",
      wrongOwner,
      "lie",
      ["lie"],
      60,
    ),
  ).toThrow("SOURCE_MEMORY_NOT_FOUND");
  expect(() =>
    recordHearsay(
      db,
      "run-1",
      1,
      "chief",
      "lin_qiu",
      wrongRun,
      "leak",
      ["leak"],
      60,
    ),
  ).toThrow("SOURCE_MEMORY_NOT_FOUND");
  expect(
    db.query("SELECT count(*) AS count FROM memories WHERE kind = 'hearsay'").get(),
  ).toEqual({ count: 0 });
});

test("retrieval is owner-scoped, deterministic, relevant-first, and backfills recent memories", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["chief", "lin_qiu"] });
  seedRunRows(db, { runId: "run-2", characterIds: ["lin_qiu"] });
  seedMemory(db, {
    runId: "run-1",
    characterId: "chief",
    eventId: "chief-only",
    summary: "chief-only-secret",
    tags: ["rope"],
    turn: 99,
  });
  seedMemory(db, {
    runId: "run-2",
    characterId: "lin_qiu",
    eventId: "other-run",
    summary: "other-run-secret",
    tags: ["rope"],
    turn: 99,
  });
  seedMemory(db, {
    runId: "run-1",
    characterId: "lin_qiu",
    eventId: "important",
    summary: "important",
    tags: ["other"],
    turn: 1,
    importance: 90,
    locationId: "village_gate",
  });
  seedMemory(db, {
    runId: "run-1",
    characterId: "lin_qiu",
    eventId: "tagged",
    summary: "tagged",
    tags: ["rope"],
    turn: 2,
    importance: 60,
    locationId: "village_gate",
  });
  seedMemory(db, {
    runId: "run-1",
    characterId: "lin_qiu",
    eventId: "recent",
    summary: "recent",
    tags: ["other"],
    turn: 9,
    importance: 10,
    locationId: "village_gate",
  });

  const query = {
    runId: "run-1",
    characterId: "lin_qiu",
    tags: ["rope"],
    locationId: "unknown",
    limit: 3,
  };
  const first = retrieveMemories(db, query);
  const second = retrieveMemories(db, query);

  expect(first.map(({ eventId }) => eventId)).toEqual(["important", "tagged", "recent"]);
  expect(second).toEqual(first);
  expect(first.flatMap(({ summary }) => summary)).not.toContain("chief-only-secret");
  expect(first.flatMap(({ summary }) => summary)).not.toContain("other-run-secret");
  expect(
    retrieveMemories(db, { ...query, characterId: "' OR 1=1 --" }),
  ).toEqual([]);
});

test("retrieval rejects limits that are not bounded positive integers", () => {
  const db = openDatabase(":memory:");
  seedRunRows(db, { runId: "run-1", characterIds: ["lin_qiu"] });
  const query = {
    runId: "run-1",
    characterId: "lin_qiu",
    tags: [],
    locationId: "ancestral_hall",
  };

  for (const limit of [0, -1, 1.5, 101]) {
    expect(() => retrieveMemories(db, { ...query, limit })).toThrow("INVALID_MEMORY_LIMIT");
  }
});

test("initialization loads one character chunk once and inserts only its private memories", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-a", story);
  const traceBefore = story.readTrace();

  await ensureCharacterInitialized(db, run.id, "lin_qiu", story);
  const traceAfterFirst = story.readTrace();
  await ensureCharacterInitialized(db, run.id, "lin_qiu", story);

  expect(traceAfterFirst).toEqual([...traceBefore, "characters/lin_qiu.json"]);
  expect(story.readTrace()).toEqual(traceAfterFirst);
  expect(story.readTrace()).not.toContain("characters/chief.json");
  expect(
    db
      .query(
        "SELECT character_id, initialized FROM characters WHERE run_id = ? ORDER BY character_id",
      )
      .all(run.id),
  ).toEqual([
    { character_id: "chief", initialized: 0 },
    { character_id: "lin_qiu", initialized: 1 },
  ]);
  const rows = db
    .query<{ character_id: string; summary: string; credibility: number }, [string]>(
      "SELECT character_id, summary, credibility FROM memories WHERE run_id = ?",
    )
    .all(run.id);
  expect(rows).toEqual([
    {
      character_id: "lin_qiu",
      summary: "失踪者最后在祠堂附近出现。",
      credibility: 90,
    },
  ]);
});

test("initialization validates run and character ownership before loading a chunk", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-a", story);
  const traceBefore = story.readTrace();

  await expect(ensureCharacterInitialized(db, "missing-run", "chief", story)).rejects.toThrow(
    "RUN_NOT_FOUND",
  );
  await expect(ensureCharacterInitialized(db, run.id, "absent", story)).rejects.toThrow(
    "CHARACTER_NOT_FOUND",
  );
  expect(story.readTrace()).toEqual(traceBefore);
});
