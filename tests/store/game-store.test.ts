import { expect, test } from "bun:test";
import { z } from "zod";

import { createJsonCaller } from "../../src/ai/json-caller";
import { toGameView, toPhoneView } from "../../src/api/view";
import { retrieveMemories } from "../../src/core/perception";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { tokenizeForSearch } from "../../src/store/tokenize";
import { StoryRepository } from "../../src/story/repository";

test("tokenizeForSearch extracts Latin words and CJK unigrams/bigrams deterministically", () => {
  const tokens = tokenizeForSearch("雾村祠堂里的麻绳 rope_01");
  expect(tokens).toContain("雾村");
  expect(tokens).toContain("祠堂");
  expect(tokens).toContain("麻绳");
  expect(tokens).toContain("rope_01");
  expect(tokenizeForSearch("   ")).toBe("");
});

test("the game view reads just the latest ten nonempty narratives for this save", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const run = await store.getOrCreateRun("long-campaign", story);
  const other = await store.getOrCreateRun("other-campaign", story);
  for (let turn = 1; turn <= 36; turn++) {
    store.commitTurn(run.id, String(turn), turn - 1, {
      turn, narrative: turn % 3 === 1 ? [String(turn)] : [], events: [],
    });
    store.commitTurn(other.id, String(turn), turn - 1, {
      turn, narrative: ["unrelated"], events: [],
    });
  }
  store.loadCommittedTurns = () => { throw new Error("unbounded history read"); };
  const view = await toGameView({
    store, story, run: store.loadRun(run.id), assetUrl: (path) => path,
  });
  expect(view.narrative).toEqual([]);
  expect(view.recentHistory).toEqual(
    [7, 10, 13, 16, 19, 22, 25, 28, 31, 34].map((turn) => ({
      turn, narrative: [String(turn)],
    })),
  );
  db.close();
});

test("phone replies cannot cross into an item conversation with the same contact", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const run = await store.getOrCreateRun("mixed-channels", story);
  store.commitTurn(run.id, "mixed", 0, {
    turn: 1, narrative: [], events: [
      { type: "phone.used", id: "phone", actorId: "player", action: "call", target: "lin_qiu" },
      { type: "item.device_used", id: "item", actorId: "player", itemId: "relay",
        action: "call", target: "lin_qiu" },
      { type: "character.spoke", id: "reply", actorId: "lin_qiu", text: "道具回复", channel: "phone.call" },
    ],
  });
  const view = await toPhoneView({ store, story, run: store.loadRun(run.id) });
  expect(view.history).toEqual([{ turn: 1, contactId: "lin_qiu", action: "call" }]);
  db.close();
});

test("phone history reads communication turns only, including messages after other events", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const run = await store.getOrCreateRun("phone-history", story);
  const other = await store.getOrCreateRun("other", story);
  for (let turn = 1; turn <= 40; turn++) {
    store.commitTurn(run.id, String(turn), turn - 1, {
      turn, narrative: [turn === 2 ? "phone.used" : "等待"], events: turn % 20 === 0 ? [
        { type: "player.waited", id: "first", actorId: "player", locationId: "village_gate" },
        { type: "phone.used", id: "second", actorId: "player",
          action: "message", target: "lin_qiu", text: String(turn) },
        { type: "character.spoke", id: "reply", actorId: "lin_qiu",
          text: "收到", channel: "phone.message" },
      ] : [],
    });
  }
  store.commitTurn(other.id, "other", 0, {
    turn: 1, narrative: [], events: [
      { type: "phone.used", id: "unrelated", actorId: "player", action: "call", target: "lin_qiu" },
    ],
  });
  store.loadCommittedTurns = () => { throw new Error("unbounded history read"); };
  const view = await toPhoneView({ store, story, run: store.loadRun(run.id) });
  expect(view.history).toEqual([20, 40].map((turn) => ({
    turn, contactId: "lin_qiu", action: "message", text: String(turn), reply: "收到",
  })));
  db.close();
});

test("SqliteGameStore manages world_log with incremental cursor and run isolation", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const runA = await store.getOrCreateRun(crypto.randomUUID(), story);
  const runB = await store.getOrCreateRun(crypto.randomUUID(), story);

  const first = store.appendWorldLog({
    runId: runA.id,
    turn: 1,
    actionType: "move",
    locationId: "ancestral_hall",
    summary: "玩家前往祠堂",
  });
  const second = store.appendWorldLog({
    runId: runA.id,
    turn: 2,
    actionType: "take",
    locationId: "ancestral_hall",
    summary: "玩家拾取麻绳",
  });
  store.appendWorldLog({
    runId: runB.id,
    turn: 1,
    actionType: "wait",
    locationId: "village_gate",
    summary: "另一存档的等待",
  });

  expect(store.listWorldLogSince(runA.id, 0).map((e) => e.summary)).toEqual([
    "玩家前往祠堂",
    "玩家拾取麻绳",
  ]);
  expect(store.listWorldLogSince(runA.id, first.seq).map((e) => e.seq)).toEqual([
    second.seq,
  ]);
  expect(store.listWorldLogSince(runA.id, second.seq)).toEqual([]);
  db.close();
});

test("SqliteGameStore isolates private character_directions with TTL expiration", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);

  store.setCharacterDirection(run.id, {
    characterId: "chief",
    objective: "把玩家引离祠堂供桌",
    guidance: "保持客气但转移话题",
    issuedTurn: 2,
    expiresAtTurn: 5,
  });

  expect(store.getActiveCharacterDirection(run.id, "chief", 2)?.objective).toBe(
    "把玩家引离祠堂供桌",
  );
  expect(store.getActiveCharacterDirection(run.id, "chief", 5)?.objective).toBe(
    "把玩家引离祠堂供桌",
  );
  expect(store.getActiveCharacterDirection(run.id, "chief", 6)).toBeUndefined();
  expect(store.getActiveCharacterDirection(run.id, "lin_qiu", 2)).toBeUndefined();
  db.close();
});

test("SqliteGameStore entity_ledger overwrites per entity without unbounded growth", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);

  store.upsertEntityLedger(run.id, {
    characterId: "chief",
    entityId: "player",
    stance: "cautious",
    knownFacts: ["外来调查者"],
    updatedTurn: 1,
  });
  store.upsertEntityLedger(run.id, {
    characterId: "chief",
    entityId: "player",
    stance: "hostile",
    knownFacts: ["外来调查者", "拿走了祠堂麻绳"],
    updatedTurn: 4,
  });

  const ledger = store.listEntityLedger(run.id, "chief");
  expect(ledger).toHaveLength(1);
  expect(ledger[0]).toEqual({
    characterId: "chief",
    entityId: "player",
    stance: "hostile",
    trust: 0,
    suspicion: 0,
    knownFacts: ["外来调查者", "拿走了祠堂麻绳"],
    updatedTurn: 4,
  });
  expect(store.listEntityLedger(run.id, "lin_qiu")).toEqual([]);
  db.close();
});

test("4-tier memory preserves pinned canon, recent dialogue, and recalls 50-turn-old keywords via FTS5", async () => {
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const story = await StoryRepository.open("stories/fixture");
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);

  // L0: Pinned canon memory at turn 0
  store.insertMemories(run.id, [
    {
      id: "m-canon",
      characterId: "chief",
      eventId: "canon:0",
      kind: "canon",
      turn: 0,
      locationId: "ancestral_hall",
      summary: "我是雾村失踪案的真正主谋，绝对不能暴露账册位置。",
      importance: 100,
      credibility: 100,
      tags: ["canon"],
      pinned: true,
    },
    // Old clue at turn 2 with low importance (60) containing a specific keyword
    {
      id: "m-old-clue",
      characterId: "chief",
      eventId: "e:2",
      kind: "experienced",
      turn: 2,
      locationId: "village_gate",
      summary: "有人在石桥下藏了一把生锈铜钥匙。",
      importance: 60,
      credibility: 100,
      tags: ["clue"],
    },
    // Another character's private secret containing the same keyword (must never leak!)
    {
      id: "m-lin-secret",
      characterId: "lin_qiu",
      eventId: "e:secret",
      kind: "canon",
      turn: 0,
      locationId: "village_gate",
      summary: "林秋私密记录：生锈铜钥匙其实在井口。",
      importance: 100,
      credibility: 100,
      tags: ["secret"],
      pinned: true,
    },
  ]);

  // Flood 30 high-importance (90) story events between turns 3..32
  const flood = Array.from({ length: 30 }, (_, index) => ({
    id: `m-flood-${index}`,
    characterId: "chief",
    eventId: `e:flood:${index}`,
    kind: "witnessed" as const,
    turn: index + 3,
    locationId: "ancestral_hall",
    summary: `第 ${index + 3} 回合发生的常规村中异响事件`,
    importance: 90,
    credibility: 90,
    tags: ["story.event"],
  }));
  store.insertMemories(run.id, flood);

  // Recent dialogue at turn 52 with importance 60 (previously evicted by 30x importance-90!)
  store.insertMemories(run.id, [
    {
      id: "m-recent-talk",
      characterId: "chief",
      eventId: "e:52",
      kind: "experienced",
      turn: 52,
      locationId: "ancestral_hall",
      summary: "player spoke to chief: 你刚才为什么躲着我？",
      importance: 60,
      credibility: 100,
      tags: ["player.spoke"],
    },
    // Multiple inferences (must be capped separately and not crowd out facts)
    {
      id: "m-inf-1",
      characterId: "chief",
      eventId: "e:50",
      kind: "inference",
      turn: 50,
      locationId: "ancestral_hall",
      summary: "猜测一：他可能在试探我",
      importance: 60,
      credibility: 60,
      tags: ["belief"],
    },
    {
      id: "m-inf-2",
      characterId: "chief",
      eventId: "e:51",
      kind: "inference",
      turn: 51,
      locationId: "ancestral_hall",
      summary: "猜测二：他见过林秋",
      importance: 60,
      credibility: 60,
      tags: ["belief"],
    },
    {
      id: "m-inf-3",
      characterId: "chief",
      eventId: "e:52b",
      kind: "inference",
      turn: 52,
      locationId: "ancestral_hall",
      summary: "猜测三：他知道密道",
      importance: 60,
      credibility: 60,
      tags: ["belief"],
    },
  ]);

  const retrieved = retrieveMemories(db, {
    runId: run.id,
    characterId: "chief",
    tags: ["ancestral_hall"],
    locationId: "ancestral_hall",
    queryText: "请问你见过生锈铜钥匙吗？",
    limit: 16,
  });

  const ids = retrieved.map((m) => m.id);
  // L0 pinned canon preserved
  expect(ids).toContain("m-canon");
  // L1 recent dialogue preserved despite 30 importance-90 events!
  expect(ids).toContain("m-recent-talk");
  // L2 50-turn-old keyword recalled via FTS5!
  expect(ids).toContain("m-old-clue");
  // Strict owner isolation
  expect(ids).not.toContain("m-lin-secret");
  // L3 inferences capped (<= 2)
  expect(retrieved.filter((m) => m.kind === "inference").length).toBeLessThanOrEqual(2);
  expect(retrieved.length).toBeLessThanOrEqual(16);

  // Compaction condenses old unarchived memories while keeping FTS5 searchable
  const compacted = store.compactCharacterMemories(run.id, "chief", 52, {
    threshold: 20,
    keepRecent: 8,
  });
  expect(compacted.archivedCount).toBeGreaterThan(0);
  expect(compacted.summaryId).toBeDefined();

  const afterCompact = retrieveMemories(db, {
    runId: run.id,
    characterId: "chief",
    tags: ["ancestral_hall"],
    locationId: "ancestral_hall",
    queryText: "生锈铜钥匙",
    limit: 16,
  });
  expect(afterCompact.map((m) => m.id)).toContain("m-canon");
  expect(afterCompact.map((m) => m.id)).toContain("m-recent-talk");
  expect(afterCompact.map((m) => m.id)).toContain("m-old-clue");
  db.close();
});

test("createJsonCaller strips Markdown JSON fences and retries transient failures when configured", async () => {
  const schema = z.object({ ok: z.literal(true) }).strict();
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
        return new Response("overloaded", { status: 503 });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: '<think>checking</think>\n```json\n{"ok":true}\n```',
            },
          },
        ],
      });
    }) as unknown as typeof fetch,
  });

  await expect(
    caller({
      purpose: "npc",
      system: "Return JSON.",
      input: {},
      schema,
    }),
  ).resolves.toEqual({ ok: true });
  expect(attempts).toBe(2);

  // Schema-repair retry when first JSON violates schema
  let repairAttempts = 0;
  const repairCaller = createJsonCaller({
    baseUrl: "https://model.example/v1/",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 1_000,
    maxRetries: 1,
    fetchImpl: (async () => {
      repairAttempts += 1;
      return Response.json({
        choices: [
          {
            message: {
              content:
                repairAttempts === 1 ? '{"wrong":1}' : '```json\n{"ok":true}\n```',
            },
          },
        ],
      });
    }) as unknown as typeof fetch,
  });

  await expect(
    repairCaller({
      purpose: "director",
      system: "Return JSON.",
      input: {},
      schema,
    }),
  ).resolves.toEqual({ ok: true });
  expect(repairAttempts).toBe(2);
});
