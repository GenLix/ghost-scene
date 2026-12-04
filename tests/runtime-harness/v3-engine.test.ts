import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRequest } from "../../src/ai/call-json";
import { toGameView } from "../../src/api/view";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { getOrCreateRun } from "../../src/store/runs";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";

function writeJson(root: string, path: string, value: unknown): void {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, JSON.stringify(value, null, 2));
}

function createV3StoryFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-v3-story-"));
  writeJson(root, "manifest.json", {
    id: "v3_fixture",
    title: "V3 机制测试",
    version: "1",
    protagonist: {
      id: "player",
      name: "旅人",
      background: "边陲行者",
      abilities: ["观察"],
      relationships: [],
    },
    initialLocationId: "square",
    initialPhaseId: "explore",
    initialConfirmedLocationIds: ["square", "tavern", "shrine"],
    capabilities: { map: true, inventory: true },
    directorCadence: {
      onLocationChange: false,
      everyNActions: 2,
      onInteraction: false,
      onWait: false,
    },
    timeCycle: {
      periods: ["晨", "午", "暮"],
      turnsPerPeriod: 2,
    },
    itemsFile: "items.json",
    initialItemHolders: [
      { itemId: "chime", holder: { type: "player", id: "player" } },
      { itemId: "stone_altar", holder: { type: "location", id: "shrine" } },
      { itemId: "iron_token", holder: { type: "location", id: "square" } },
      { itemId: "herb_pack", holder: { type: "character", id: "shopkeeper" } },
    ],
    assets: [],
  });

  writeJson(root, "world/index.json", {
    locations: [
      { id: "square", file: "world/square.json", name: "集市广场", exits: ["tavern", "shrine"] },
      { id: "tavern", file: "world/tavern.json", name: "余烬酒馆", exits: ["square"] },
      { id: "shrine", file: "world/shrine.json", name: "古石坛", exits: ["square"] },
    ],
  });
  writeJson(root, "world/square.json", {
    id: "square",
    name: "集市广场",
    description: "广场中央摆着杂货摊。",
    exits: ["tavern", "shrine"],
    visibleCharacterIds: ["shopkeeper", "guide", "scholar"],
    itemIds: ["iron_token"],
  });
  writeJson(root, "world/tavern.json", {
    id: "tavern",
    name: "余烬酒馆",
    description: "温暖的酒馆。",
    exits: ["square"],
    visibleCharacterIds: ["guide", "scholar"],
    itemIds: [],
  });
  writeJson(root, "world/shrine.json", {
    id: "shrine",
    name: "古石坛",
    description: "供奉着古老石台。",
    exits: ["square"],
    visibleCharacterIds: ["guide", "scholar"],
    itemIds: ["stone_altar"],
  });

  writeJson(root, "characters/index.json", {
    characters: [
      {
        id: "shopkeeper",
        file: "characters/shopkeeper.json",
        initialLocationId: "square",
        mode: "scripted",
      },
      {
        id: "guide",
        file: "characters/guide.json",
        initialLocationId: "tavern",
        mode: "ai",
        schedule: [
          { period: "晨", locationId: "tavern", activity: "整理账簿" },
          { period: "午", locationId: "square", activity: "去集市采购" },
          { period: "暮", locationId: "tavern", activity: "点灯迎客" },
        ],
      },
      {
        id: "scholar",
        file: "characters/scholar.json",
        initialLocationId: "square",
        mode: "ai",
      },
    ],
  });

  writeJson(root, "characters/shopkeeper.json", {
    id: "shopkeeper",
    name: "陈掌柜",
    mode: "scripted",
    publicDescription: "精明的杂货摊老板，柜台上摆着草药包和行旅杂物。",
    profile: "固定功能型杂货商。",
    goals: ["招待旅人并售卖补给"],
    abilities: ["交易"],
    relationships: [],
    initialLocationId: "square",
    initialMemories: [],
    scripted: {
      greeting: "欢迎光临！需要草药包尽管开口。",
      fallbackReply: "小本生意，想买草药包就直说“买草药”。",
      rules: [
        {
          id: "buy_herb",
          keywords: ["买草药", "草药包"],
          conditions: [
            {
              type: "item_holder",
              itemId: "herb_pack",
              holderType: "character",
              holderId: "shopkeeper",
            },
          ],
          reply: "好嘞，这包干草药拿好，夜里防寒管用！",
          effects: [
            {
              type: "transfer_item",
              itemId: "herb_pack",
              to: { type: "player", id: "player" },
            },
            { type: "set_flag", id: "bought_herb", value: true },
          ],
        },
        {
          id: "already_bought",
          keywords: ["买草药", "草药包"],
          conditions: [{ type: "flag", id: "bought_herb", equals: true }],
          reply: "最后那包草药你已经买走啦。",
          effects: [],
        },
      ],
    },
  });

  writeJson(root, "characters/guide.json", {
    id: "guide",
    name: "苏晚",
    mode: "ai",
    publicDescription: "穿着素色布裙的酒馆掌柜，眉眼温和却透着一丝戒备。",
    profile: "余烬酒馆掌柜，暗中保管着沉星之夜的旧钥匙线索。",
    secrets: ["她其实是前代守钟人的女儿，秘密藏着地窖暗门"],
    goals: ["守住酒馆并确认来者的诚意"],
    abilities: ["打探消息"],
    relationships: [],
    initialLocationId: "tavern",
    initialMemories: [
      {
        summary: "十年前沉星之夜，镇北钟楼曾无风自鸣。",
        importance: 95,
        credibility: 100,
        tags: ["bell", "core"],
        pinned: true,
      },
      {
        summary: "地窖暗门密码藏在母亲留下的绝密木匣里。",
        importance: 85,
        credibility: 100,
        tags: ["secret", "cellar"],
      },
    ],
    schedule: [
      { period: "晨", locationId: "tavern", activity: "整理账簿" },
      { period: "午", locationId: "square", activity: "去集市采购" },
      { period: "暮", locationId: "tavern", activity: "点灯迎客" },
    ],
  });

  writeJson(root, "characters/scholar.json", {
    id: "scholar",
    name: "陆渊",
    mode: "ai",
    publicDescription: "背着羊皮书袋的游方学者。",
    profile: "正在记录灰烬边陲古老遗迹的学者。",
    goals: ["收集遗迹史料"],
    abilities: ["考据"],
    relationships: [],
    initialLocationId: "square",
    initialMemories: [],
  });

  writeJson(root, "items.json", [
    {
      id: "chime",
      name: "传音铜铃",
      description: "轻摇即可远距传音。",
      placement: "portable",
      initialHolder: { type: "player", id: "player" },
      actions: ["inspect"],
      capabilities: {
        communicator: {
          label: "铜铃传音",
          history: true,
          contacts: [
            { id: "guide", name: "苏晚", callable: true, messageable: true },
          ],
        },
      },
    },
    {
      id: "stone_altar",
      name: "古石火盆",
      description: "嵌在石坛中央的固定青铜火盆。",
      placement: "scene",
      initialHolder: { type: "location", id: "shrine" },
      actions: ["inspect", "use"],
      useOutcomes: [
        {
          conditions: [],
          effects: [{ type: "set_flag", id: "altar_lit", value: true }],
          narrative: ["你点燃了石坛中央的古石火盆，幽蓝火苗骤然升起。"],
        },
      ],
    },
    {
      id: "iron_token",
      name: "铁牌",
      description: "一枚沉甸甸的旧铁牌。",
      placement: "portable",
      initialHolder: { type: "location", id: "square" },
      actions: ["inspect", "take", "drop", "use"],
      useOutcomes: [
        {
          conditions: [],
          effects: [{ type: "set_flag", id: "token_used", value: true }],
          narrative: ["你摩挲铁牌背面的刻痕，记住了上面的星纹。"],
        },
      ],
    },
    {
      id: "herb_pack",
      name: "干草药包",
      description: "陈掌柜配好的驱寒草药。",
      placement: "portable",
      initialHolder: { type: "character", id: "shopkeeper" },
      actions: ["inspect", "drop"],
    },
  ]);

  writeJson(root, "story/index.json", {
    phases: [{ id: "explore" }],
    beats: [
      {
        id: "light_shrine",
        file: "story/beats/light_shrine.json",
        phaseId: "explore",
        locationId: "shrine",
        requiredFlags: ["altar_lit"],
      },
    ],
    events: [],
    endings: [{ id: "dawn", title: "微明", requiresBeatIds: ["light_shrine"] }],
  });

  writeJson(root, "story/beats/light_shrine.json", {
    id: "light_shrine",
    conditions: [{ type: "flag", id: "altar_lit", equals: true }],
    effects: [{ type: "reach_ending", endingId: "dawn" }],
    narrative: ["火光照亮古石坛，真相浮现。"],
  });

  return root;
}

test("scripted NPC responds deterministically with zero LLM calls and zero memory rows, and transfers shop items", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-scripted", story);

  let modelCalls = 0;
  const model = async <T>(req: ModelRequest<T>) => {
    modelCalls += 1;
    if (req.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "",
      } as T;
    }
    return { characterId: "scholar", speech: "嗯。" } as T;
  };

  // Talk to scripted shopkeeper to buy herb_pack
  const res = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "req-1",
    expectedTurn: 0,
    action: { type: "talk", characterId: "shopkeeper", text: "我要买草药包" },
    model,
  });

  expect(modelCalls).toBe(0);
  expect(res.narrative.some((line) => line.includes("陈掌柜") && line.includes("草药"))).toBe(true);

  const view = await toGameView({
    db,
    story,
    run: createSqliteStore(db).loadRun(run.id),
    assetUrl: (p) => p,
  });
  expect(view.inventory.some((item) => item.id === "herb_pack")).toBe(true);
  expect(view.presentCharacters.find((c) => c.id === "shopkeeper")?.mode).toBe("scripted");

  // Scripted NPC must have 0 memory rows
  const shopkeeperMemories = db
    .query<{ count: number }, [string]>(
      "SELECT count(*) AS count FROM memories WHERE run_id = ? AND character_id = 'shopkeeper'",
    )
    .get(run.id);
  expect(shopkeeperMemories?.count).toBe(0);
  db.close();
});

test("inspect exposes only publicDescription and never leaks private profile or secrets", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-inspect", story);
  const noopModel = async <T>(): Promise<T> => {
    throw new Error("SHOULD_NOT_CALL_MODEL");
  };

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r1",
    expectedTurn: 0,
    action: { type: "move", to: "tavern" },
    model: noopModel,
  });

  const inspected = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r2",
    expectedTurn: 1,
    action: { type: "inspect", targetId: "guide" },
    model: async <T>(req: ModelRequest<T>) => {
      if (req.purpose === "director") {
        return {
          eventIds: [],
          awakenCharacterIds: [],
          relocations: [],
          characterDirections: [],
          directorNotes: "",
        } as T;
      }
      throw new Error("UNEXPECTED_NPC_CALL");
    },
  });

  const text = inspected.narrative.join("\n");
  expect(text).toContain("穿着素色布裙的酒馆掌柜");
  expect(text).not.toContain("旧钥匙线索");
  expect(text).not.toContain("守钟人的女儿");
  db.close();
});

test("items distinguish scene-fixed objects (usable in scene, non-takeable) from portable hand items", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-items", story);
  const directorModel = async <T>(req: ModelRequest<T>) => {
    if (req.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "",
      } as T;
    }
    return { characterId: (req.input as any).character.id } as T;
  };

  // Portable item on ground cannot be used before taking
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "bad-use-ground",
      expectedTurn: 0,
      action: { type: "use", itemId: "iron_token" },
      model: directorModel,
    }),
  ).rejects.toThrow("ITEM_NOT_IN_INVENTORY");

  // Take portable item, then use in hand -> succeeds
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "take-token",
    expectedTurn: 0,
    action: { type: "take", itemId: "iron_token" },
    model: directorModel,
  });
  const usedInHand = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "use-token",
    expectedTurn: 1,
    action: { type: "use", itemId: "iron_token" },
    model: directorModel,
  });
  expect(usedInHand.narrative.some((n) => n.includes("星纹"))).toBe(true);

  // Move to shrine where scene-fixed stone_altar sits
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "go-shrine",
    expectedTurn: 2,
    action: { type: "move", to: "shrine" },
    model: directorModel,
  });

  const shrineView = await toGameView({
    db,
    story,
    run: createSqliteStore(db).loadRun(run.id),
    assetUrl: (p) => p,
  });
  const altarItem = shrineView.visibleItems.find((i) => i.id === "stone_altar");
  expect(altarItem?.placement).toBe("scene");
  expect(altarItem?.actions).toEqual(["inspect", "use"]);

  // Cannot take scene-fixed item
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "bad-take-altar",
      expectedTurn: 3,
      action: { type: "take", itemId: "stone_altar" },
      model: directorModel,
    }),
  ).rejects.toThrow("ITEM_NOT_TAKEABLE");

  // Can use scene-fixed item directly in scene!
  const usedScene = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "use-altar",
    expectedTurn: 3,
    action: { type: "use", itemId: "stone_altar" },
    model: directorModel,
  });
  expect(usedScene.narrative.some((n) => n.includes("古石火盆"))).toBe(true);
  db.close();
});

test("remote communicate sets anti-spatial-illusion groundTruth, talk anchors NPC, and relationshipDelta persists", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-remote-anchor", story);

  let capturedRemotePayload: any;
  let capturedLocalPayload: any;

  // Turn 1: Remote message from square to guide (at tavern)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "remote-msg",
    expectedTurn: 0,
    action: {
      type: "item.communicate",
      itemId: "chime",
      characterId: "guide",
      mode: "message",
      text: "苏晚，你听得见吗？",
    },
    model: async <T>(req: ModelRequest<T>) => {
      capturedRemotePayload = req.input;
      return {
        characterId: "guide",
        speech: "听得见，传音很清晰。",
        relationshipDelta: { trustDelta: 2, suspicionDelta: 0 },
      } as T;
    },
  });

  expect(capturedRemotePayload.groundTruth.interactionChannel).toBe("remote");
  expect(capturedRemotePayload.groundTruth.playerInSameLocation).toBe(false);
  expect(capturedRemotePayload.groundTruth.playerHeldItemIds).toBeUndefined();
  expect(capturedRemotePayload.allowedActions).toEqual([{ type: "wait" }]);

  // Verify trust delta persisted to entity_ledger
  const ledgerAfterRemote = createSqliteStore(db).listEntityLedger(run.id, "guide");
  expect(ledgerAfterRemote.find((e) => e.entityId === "player")?.trust).toBe(2);

  // Move to tavern (turn 2 -> triggers schedule? Wait: period changes at turn 2 -> '午', guide scheduled to square!)
  // So talk to guide at square on turn 2 or stay in square! Wait: let's check deterministic schedule!
  const waitRes = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "wait-schedule",
    expectedTurn: 1,
    action: { type: "wait" },
    model: async <T>(req: ModelRequest<T>) => {
      if (req.purpose === "director") {
        return {
          eventIds: [],
          awakenCharacterIds: [],
          relocations: [],
          characterDirections: [],
          directorNotes: "",
        } as T;
      }
      return { characterId: (req.input as any).character.id } as T;
    },
  });
  expect(waitRes.events.some((e) => e.type === "schedule.relocated" && e.actorId === "guide" && e.to === "square")).toBe(true);

  // Now guide is at square with player! Talk locally -> NPC must be anchored to [{ type: "wait" }]
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "local-talk",
    expectedTurn: 2,
    action: { type: "talk", characterId: "guide", text: "正好在广场遇到你" },
    model: async <T>(req: ModelRequest<T>) => {
      if ((req.input as any).character?.id === "guide") {
        capturedLocalPayload = req.input;
      }
      return {
        characterId: (req.input as any).character.id,
        speech: "是啊，我刚过来采买。",
      } as T;
    },
  });

  expect(capturedLocalPayload.groundTruth.interactionChannel).toBe("local");
  expect(capturedLocalPayload.groundTruth.playerInSameLocation).toBe(true);
  expect(capturedLocalPayload.groundTruth.playerHeldItemIds).toContain("chime");
  expect(capturedLocalPayload.allowedActions).toEqual([{ type: "wait" }]);
  expect(capturedLocalPayload.groundTruth.relationshipWithPlayer.trust).toBe(2);
  db.close();
});

test("passive exploration locks Director awakenCharacterIds to empty and provides progress awareness", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-dir-passive", story);

  let capturedDirectorInput: any;
  let capturedDirectorSchemaJson = "";

  // Turn 1: passive move to tavern
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "m1",
    expectedTurn: 0,
    action: { type: "move", to: "tavern" },
    model: async <T>(): Promise<T> => {
      throw new Error("SHOULD_NOT_CALL_ON_TURN_1");
    },
  });

  // Turn 2: passive inspect (everyNActions: 2 triggers director on passive exploration)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "m2",
    expectedTurn: 1,
    action: { type: "inspect", targetId: "tavern" },
    model: async <T>(req: ModelRequest<T>) => {
      expect(req.purpose).toBe("director");
      capturedDirectorInput = req.input;
      const { z } = await import("zod");
      capturedDirectorSchemaJson = JSON.stringify(z.toJSONSchema(req.schema));
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "玩家正在探索酒馆。",
      } as T;
    },
  });

  expect(capturedDirectorInput.worldState.progress).toBeDefined();
  expect(capturedDirectorInput.worldState.progress.totalBeats).toBe(1);
  expect(capturedDirectorInput.worldState.progress.remainingBeats[0].id).toBe("light_shrine");
  // awakenCharacterIds must be locked to maxItems: 0 during passive exploration!
  expect(capturedDirectorSchemaJson).toContain('"awakenCharacterIds":{"default":[],"maxItems":0');
  db.close();
});

test("controlled gossip spreads non-secret public memories between co-located AI NPCs while keeping secrets isolated", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-gossip", story);

  // Turn 1: remote message to guide initializes guide's initial memories (1 public core bell memory + 1 tagged 'secret' cellar memory)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "g1",
    expectedTurn: 0,
    action: {
      type: "item.communicate",
      itemId: "chime",
      characterId: "guide",
      mode: "message",
      text: "你好",
    },
    model: async <T>(req: ModelRequest<T>) => {
      return { characterId: (req.input as any).character.id, speech: "你好。" } as T;
    },
  });

  // Turn 2: period shifts to '午', guide moves to square (co-located with scholar) -> controlled gossip runs
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "g2",
    expectedTurn: 1,
    action: { type: "wait" },
    model: async <T>(req: ModelRequest<T>) => {
      if (req.purpose === "director") {
        return {
          eventIds: [],
          awakenCharacterIds: [],
          relocations: [],
          characterDirections: [],
          directorNotes: "",
        } as T;
      }
      return { characterId: (req.input as any).character.id } as T;
    },
  });

  const scholarGossip = db
    .query<{ summary: string; kind: string; credibility: number }, [string]>(
      "SELECT summary, kind, credibility FROM memories WHERE run_id = ? AND character_id = 'scholar' AND kind = 'hearsay'",
    )
    .all(run.id);

  expect(scholarGossip.some((m) => m.summary.includes("沉星之夜") && m.credibility === 60)).toBe(true);
  expect(scholarGossip.some((m) => m.summary.includes("绝密木匣"))).toBe(false);
  db.close();
});

test("archived item-witnessed memories with English IDs are recallable by Chinese item names in long FTS5 queries", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await getOrCreateRun(db, "inst-fts-zh", story);

  // Turn 1: take iron_token ("铁牌") in square in front of scholar (silent witness)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "take-iron",
    expectedTurn: 0,
    action: { type: "take", itemId: "iron_token" },
    model: async <T>(): Promise<T> => {
      throw new Error("UNEXPECTED_MODEL_CALL");
    },
  });

  // Push 80 filler memories across 3 compaction cycles so the witnessed row is archived and scrolled past reflections
  for (let i = 2; i <= 82; i += 1) {
    store.insertMemories(run.id, [
      {
        id: `filler-${i}`,
        characterId: "scholar",
        eventId: `filler-ev-${i}`,
        kind: "witnessed",
        turn: i,
        locationId: "square",
        summary: `第 ${i} 回合广场人来人往。`,
        importance: i > 20 ? 75 : 35,
        credibility: 90,
        tags: ["square"],
      },
    ]);
    if (i % 25 === 0) {
      store.compactCharacterMemories(run.id, "scholar", i);
    }
  }
  store.compactCharacterMemories(run.id, "scholar", 83);

  const archivedItemRow = db
    .query<{ archived: number }, [string]>(
      "SELECT archived FROM memories WHERE run_id = ? AND character_id = 'scholar' AND kind = 'witnessed' AND summary LIKE '%iron_token%'",
    )
    .get(run.id);
  expect(archivedItemRow?.archived).toBe(1);

  const { retrieveMemories } = await import("../../src/core/perception");
  const longQuery =
    "陆先生，我绕着边陲走了好几天，去过酒馆也去过石坛，临行前最后核对一件事：第一天在广场上，那枚铁牌是我当着你的面拿走的吧？";
  const recalled = retrieveMemories(db, {
    runId: run.id,
    characterId: "scholar",
    tags: ["square"],
    locationId: "square",
    queryText: longQuery,
    limit: 20,
  });

  expect(recalled.some((m) => m.kind === "witnessed" && m.summary.includes("iron_token"))).toBe(true);
  db.close();
});

test("Director cadence forbids awakening off-screen NPCs when no event involves them", async () => {
  const { planDirectorCadence } = await import("../../src/runtime-harness/director");
  let capturedSchemaJson = "";
  const input = {
    protagonist: {
      id: "player" as const,
      name: "旅人",
      background: "边陲行者",
      abilities: [],
      relationships: [],
    },
    cadenceReason: "wait" as const,
    allowAwaken: true,
    worldState: {
      turn: 5,
      phaseId: "explore",
      currentLocationId: "shrine",
      flags: {},
      completedBeatIds: [],
      confirmedLocationIds: ["square", "tavern", "shrine"],
      playerInventoryIds: [],
      characterLocations: { guide: "tavern", scholar: "square" },
      characters: [
        { id: "guide", name: "苏晚", mode: "ai" as const, homeLocationId: "tavern", currentLocationId: "tavern" },
        { id: "scholar", name: "陆渊", mode: "ai" as const, homeLocationId: "square", currentLocationId: "square" },
      ],
      blockedCharacterIds: [],
      validLocations: [
        { id: "square", name: "集市广场" },
        { id: "tavern", name: "余烬酒馆" },
        { id: "shrine", name: "古石坛" },
      ],
    },
    recentWorldLog: [],
    activeDirections: [],
    directorNotes: "",
    eligibleEvents: [],
  };

  await expect(
    planDirectorCadence(input, async <T>(req: ModelRequest<T>) => {
      const { z } = await import("zod");
      capturedSchemaJson = JSON.stringify(z.toJSONSchema(req.schema));
      return {
        eventIds: [],
        awakenCharacterIds: ["guide"],
        relocations: [],
        characterDirections: [],
        directorNotes: "尝试隔空唤醒",
      } as T;
    }),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");
  expect(capturedSchemaJson).toContain('"awakenCharacterIds":{"default":[],"maxItems":0');
});

test("controlled gossip never duplicates an event already witnessed by the listener", async () => {
  const root = createV3StoryFixture();
  writeJson(root, "manifest.json", {
    ...JSON.parse(await Bun.file(join(root, "manifest.json")).text()),
    timeCycle: { periods: ["晨", "午", "暮"], turnsPerPeriod: 4 },
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "inst-gossip-dedupe", story);
  const noopDir = async <T>(req: ModelRequest<T>) => {
    if (req.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "",
      } as T;
    }
    return { characterId: (req.input as any).character.id } as T;
  };

  // Turns 1..4: advance into period '午' (turn 4) so guide moves to square alongside scholar
  for (let t = 0; t < 4; t += 1) {
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId: `d-${t}`,
      expectedTurn: t,
      action: { type: "inspect", targetId: "square" },
      model: noopDir,
    });
  }
  // Turn 5 (still '午', both guide and scholar in square): both witness player take iron_token
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "d-take",
    expectedTurn: 4,
    action: { type: "take", itemId: "iron_token" },
    model: noopDir,
  });
  // Turn 6 (still '午', both in square, everyNActions=2 triggers director & gossip)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "d-gossip",
    expectedTurn: 5,
    action: { type: "inspect", targetId: "square" },
    model: noopDir,
  });

  const duplicateHearsay = db
    .query<{ summary: string }, [string]>(
      "SELECT summary FROM memories WHERE run_id = ? AND kind = 'hearsay' AND summary LIKE '%iron_token%'",
    )
    .all(run.id);
  expect(duplicateHearsay).toEqual([]);
  db.close();
});

test("multi-topic Chinese FTS5 recall retrieves archived witnessed item memory alongside 5 competing dialogue memories", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await getOrCreateRun(db, "inst-fts-multitopic", story);

  // Turn 1: scholar witnesses player take iron_token ("铁牌")
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "mt-1",
    expectedTurn: 0,
    action: { type: "take", itemId: "iron_token" },
    model: async <T>(): Promise<T> => {
      throw new Error("UNEXPECTED");
    },
  });

  // Insert 5 competing long dialogue memories about "旧木牌" + "广场" + "先生" plus 30 filler rows so all are archived
  for (let i = 2; i <= 6; i += 1) {
    store.insertMemories(run.id, [
      {
        id: `dlg-${i}`,
        characterId: "scholar",
        eventId: `dlg-ev-${i}`,
        kind: "experienced",
        turn: i,
        locationId: "square",
        summary: `陆先生，你还记得我在广场上托你记着的那枚刻着松鹤的旧木牌吗？这是第 ${i} 次核对旧木牌和广场的事。`,
        importance: 60,
        credibility: 100,
        tags: ["square", "dialogue"],
      },
    ]);
  }
  for (let i = 7; i <= 40; i += 1) {
    store.insertMemories(run.id, [
      {
        id: `pad-${i}`,
        characterId: "scholar",
        eventId: `pad-ev-${i}`,
        kind: "witnessed",
        turn: i,
        locationId: "square",
        summary: `第 ${i} 回合风吹过石阶。`,
        importance: 35,
        credibility: 90,
        tags: ["square"],
      },
    ]);
  }
  store.compactCharacterMemories(run.id, "scholar", 41);

  const { retrieveMemories } = await import("../../src/core/perception");
  const recalled = retrieveMemories(db, {
    runId: run.id,
    characterId: "scholar",
    tags: ["square"],
    locationId: "square",
    queryText:
      "陆先生，临行前最后核对一次：你还记得我第一天在广场托你记着的那枚旧木牌刻着哪两个字吗？铁牌也是我从你那儿拿的对吧？",
    limit: 20,
  });

  expect(recalled.some((m) => m.summary.includes("松鹤"))).toBe(true);
  expect(
    recalled.some(
      (m) => m.kind === "witnessed" && m.summary.includes("iron_token"),
    ),
  ).toBe(true);
  db.close();
});

test("optional cadence Director gracefully degrades on MODEL_TIMEOUT while staying fail-closed on MODEL_OUTPUT_INVALID", async () => {
  const root = createV3StoryFixture();
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await getOrCreateRun(db, "inst-cadence-timeout", story);

  // Turn 1: passive inspect (everyNActions: 2 -> does not call director yet)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "ct-1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "square" },
    model: async <T>(): Promise<T> => {
      throw new Error("UNEXPECTED");
    },
  });

  // Turn 2: passive inspect triggers cadence Director, which times out -> turn STILL commits gracefully!
  const res = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "ct-2",
    expectedTurn: 1,
    action: { type: "inspect", targetId: "square" },
    model: async <T>(): Promise<T> => {
      throw new Error("MODEL_TIMEOUT");
    },
  });
  expect(res.turn).toBe(2);
  expect(store.loadRun(run.id).turn).toBe(2);
  expect(store.loadRunEngineState(run.id).actionsSinceDirector).toBeGreaterThanOrEqual(2);

  // Turn 3: cadence Director returns invalid schema -> MUST STILL fail closed and roll back!
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "ct-3",
      expectedTurn: 2,
      action: { type: "inspect", targetId: "square" },
      model: async <T>(): Promise<T> => {
        throw new Error("MODEL_OUTPUT_INVALID");
      },
    }),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");
  expect(store.loadRun(run.id).turn).toBe(2);
  db.close();
});
