import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRequest } from "../../src/ai/call-json";
import { createHandler } from "../../src/server";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";
import { validateStory } from "../../src/story/validate";

function writeJson(root: string, relative: string, value: unknown): void {
  const full = join(root, relative);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, JSON.stringify(value, null, 2));
}

function createPhoneFreeRpgStory(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-rpg-item-device-"));

  // Notice: NO capabilities.phone in manifest.json and NO phone/ directory!
  writeJson(root, "manifest.json", {
    id: "sword_realm",
    title: "青云剑境",
    version: "1",
    protagonist: {
      id: "player",
      name: "陆沉",
      background: "青云宗外门弟子，奉命调查山门异变。",
      abilities: ["御剑基础", "灵识探查"],
      relationships: [
        { characterId: "elder_su", description: "驻守藏书阁的苏长老。" },
      ],
    },
    initialLocationId: "mountain_gate",
    initialPhaseId: "act1",
    initialConfirmedLocationIds: ["mountain_gate", "library"],
    capabilities: {
      map: true,
      inventory: true,
    },
    itemsFile: "items.json",
    initialItemHolders: [
      {
        itemId: "jade_slip",
        holder: { type: "location", id: "mountain_gate" },
      },
      {
        itemId: "ancient_codex",
        holder: { type: "player", id: "player" },
      },
    ],
    assets: [],
  });

  writeJson(root, "world/index.json", {
    locations: [
      {
        id: "mountain_gate",
        file: "world/mountain_gate.json",
        name: "山门石阶",
        exits: ["library"],
      },
      {
        id: "library",
        file: "world/library.json",
        name: "藏书阁",
        exits: ["mountain_gate"],
      },
    ],
  });
  writeJson(root, "world/mountain_gate.json", {
    id: "mountain_gate",
    name: "山门石阶",
    description: "云雾缭绕的青石阶梯。",
    exits: ["library"],
    visibleCharacterIds: [],
    itemIds: ["jade_slip"],
  });
  writeJson(root, "world/library.json", {
    id: "library",
    name: "藏书阁",
    description: "古籍成排的木楼。",
    exits: ["mountain_gate"],
    visibleCharacterIds: ["elder_su"],
    itemIds: [],
  });

  writeJson(root, "characters/index.json", {
    characters: [
      {
        id: "elder_su",
        file: "characters/elder_su.json",
        initialLocationId: "library",
      },
    ],
  });
  writeJson(root, "characters/elder_su.json", {
    id: "elder_su",
    name: "苏长老",
    profile: "沉稳寡言的藏书阁守护者。",
    goals: ["守护镇宗剑谱"],
    abilities: ["传音术"],
    relationships: [
      { characterId: "player", description: "外门弟子。" },
    ],
    initialLocationId: "library",
    initialMemories: [
      {
        summary: "镇宗剑谱昨晚曾发出异响。",
        importance: 90,
        credibility: 100,
        tags: ["sword_manual"],
      },
    ],
  });

  writeJson(root, "items.json", [
    {
      id: "jade_slip",
      name: "传音玉简",
      description: "一枚温润的青色玉简，可远距离传音。",
      initialHolder: { type: "location", id: "mountain_gate" },
      actions: ["inspect", "take", "drop"],
      useOutcomes: [],
      capabilities: {
        communicator: {
          label: "传音玉简",
          history: true,
          contacts: [
            {
              id: "elder_su",
              name: "苏长老",
              callable: true,
              messageable: true,
              callLabel: "灵识传音",
              messageLabel: "刻字传讯",
            },
          ],
        },
      },
    },
    {
      id: "ancient_codex",
      name: "宗门典籍",
      description: "记载青云宗旧事的手抄卷宗。",
      initialHolder: { type: "player", id: "player" },
      actions: ["inspect"],
      useOutcomes: [],
      capabilities: {
        archive: {
          label: "翻阅典籍",
          pages: [
            {
              id: "sword_seal",
              file: "archives/sword_seal.json",
              title: "镇宗剑印考",
              snippet: "关于剑谱封印的古老记载。",
              keywords: ["剑谱", "封印"],
              conditions: [],
            },
          ],
        },
      },
    },
  ]);

  writeJson(root, "archives/sword_seal.json", {
    id: "sword_seal",
    title: "镇宗剑印考",
    body: "剑印每逢晦夜便会松动，需由藏书阁长老重新加固。",
  });

  writeJson(root, "story/beats/seal_restored.json", {
    id: "seal_restored",
    conditions: [{ type: "location", characterId: "player", locationId: "library" }],
    effects: [{ type: "reach_ending", endingId: "peace" }],
    narrative: ["你与苏长老联手加固了剑印。"],
  });

  writeJson(root, "story/index.json", {
    phases: [{ id: "act1" }],
    beats: [
      {
        id: "seal_restored",
        file: "story/beats/seal_restored.json",
        phaseId: "act1",
        locationId: "library",
        requiredFlags: [],
      },
    ],
    events: [],
    recoveryGoals: [],
    endings: [
      {
        id: "peace",
        title: "剑印重固",
        requiresBeatIds: ["seal_restored"],
      },
    ],
  });

  return root;
}

test("disabled inventory blocks device views and searches even for initially held items", async () => {
  const root = createPhoneFreeRpgStory();
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  manifest.capabilities.inventory = false;
  writeJson(root, "manifest.json", manifest);
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);
  const model = async () => { throw new Error("UNEXPECTED_MODEL"); };
  const handler = createHandler({ db, story, model });
  const response = await handler(new Request(
    `http://test/api/game/item?runId=${run.id}&itemId=ancient_codex`,
    { headers: { "x-installation-id": run.installationId } },
  ));
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ error: "INVENTORY_UNAVAILABLE" });
  await expect(runTurn({
    db, story, model, runId: run.id, expectedTurn: 0, requestId: "blocked-search",
    action: { type: "item.search", itemId: "ancient_codex", query: "剑谱" },
  })).rejects.toThrow("INVENTORY_UNAVAILABLE");
  expect(store.loadRun(run.id).turn).toBe(0);
  expect(store.loadDiscoveries(run.id, "page").size).toBe(0);
  db.close();
});

test("phone-free RPG story pack validates and supports itemized communicator & archive capabilities", async () => {
  const root = createPhoneFreeRpgStory();
  const diagnostics = await validateStory(root);
  expect(diagnostics).toEqual([]);

  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);

  // 1. Cannot communicate with jade_slip before picking it up!
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "r-before-take",
      expectedTurn: 0,
      action: {
        type: "item.communicate",
        itemId: "jade_slip",
        characterId: "elder_su",
        mode: "call",
      },
      model: async () => {
        throw new Error("SHOULD_NOT_CALL");
      },
    }),
  ).rejects.toThrow("ITEM_NOT_IN_INVENTORY");

  // 2. Search ancient_codex (already in inventory) -> 0 LLM calls, discovers archive page!
  let llmCalls = 0;
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r-search",
    expectedTurn: 0,
    action: {
      type: "item.search",
      itemId: "ancient_codex",
      query: "剑谱",
    },
    model: async () => {
      llmCalls += 1;
      throw new Error("SHOULD_NOT_CALL");
    },
  });
  expect(llmCalls).toBe(0);
  expect(store.loadDiscoveries(run.id, "page").has("sword_seal")).toBe(true);

  // 3. Pick up jade_slip -> 0 LLM calls
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r-take",
    expectedTurn: 1,
    action: { type: "take", itemId: "jade_slip" },
    model: async () => {
      llmCalls += 1;
      throw new Error("SHOULD_NOT_CALL");
    },
  });
  expect(llmCalls).toBe(0);

  // 4. Communicate via jade_slip -> wakes elder_su privately and records reply
  const talkResult = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r-msg",
    expectedTurn: 2,
    action: {
      type: "item.communicate",
      itemId: "jade_slip",
      characterId: "elder_su",
      mode: "message",
      text: "长老，藏书阁一切安好吗？",
    },
    model: async <T>(request: ModelRequest<T>) => {
      llmCalls += 1;
      const input = request.input as { character: { id: string } };
      return {
        characterId: input.character.id,
        speech: "剑谱有异动，速来藏书阁。",
      } as T;
    },
  });
  expect(llmCalls).toBe(1);
  expect(talkResult.narrative.join("\n")).toContain("剑谱有异动");

  // 5. Verify HTTP API /api/game and /api/game/item expose device views and no legacy phone
  const handler = createHandler({
    db,
    story,
    model: async <T>() => ({ characterId: "elder_su" }) as T,
  });
  const installId = run.installationId;
  const gameRes = await handler(
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installId },
    }),
  );
  expect(gameRes.status).toBe(200);
  const gameView = (await gameRes.json()) as {
    phone?: true;
    inventory: Array<{ id: string; deviceCapabilities?: { communicator?: string; archive?: string } }>;
  };
  expect(gameView.phone).toBeUndefined();
  expect(
    gameView.inventory.find((i) => i.id === "jade_slip")?.deviceCapabilities?.communicator,
  ).toBe("传音玉简");
  expect(
    gameView.inventory.find((i) => i.id === "ancient_codex")?.deviceCapabilities?.archive,
  ).toBe("翻阅典籍");

  const jadeRes = await handler(
    new Request(
      `http://test/api/game/item?runId=${encodeURIComponent(run.id)}&itemId=jade_slip`,
      { headers: { "x-installation-id": installId } },
    ),
  );
  expect(jadeRes.status).toBe(200);
  const jadeView = (await jadeRes.json()) as {
    itemId: string;
    communicator?: {
      label: string;
      contacts: Array<{ id: string; callLabel?: string }>;
      history?: Array<{ text?: string; reply?: string }>;
    };
  };
  expect(jadeView.communicator?.label).toBe("传音玉简");
  expect(jadeView.communicator?.contacts[0]?.callLabel).toBe("灵识传音");
  expect(jadeView.communicator?.history?.[0]?.reply).toBe("剑谱有异动，速来藏书阁。");

  const codexRes = await handler(
    new Request(
      `http://test/api/game/item?runId=${encodeURIComponent(run.id)}&itemId=ancient_codex`,
      { headers: { "x-installation-id": installId } },
    ),
  );
  expect(codexRes.status).toBe(200);
  const codexView = (await codexRes.json()) as {
    archive?: {
      label: string;
      discoveredPages: Array<{ id: string; body: string }>;
    };
  };
  expect(codexView.archive?.discoveredPages[0]?.id).toBe("sword_seal");
  expect(codexView.archive?.discoveredPages[0]?.body).toContain("剑印");

  // 6. Drop jade_slip -> /api/game/item returns 422 ITEM_NOT_IN_INVENTORY
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r-drop",
    expectedTurn: 3,
    action: { type: "drop", itemId: "jade_slip" },
    model: async () => {
      throw new Error("SHOULD_NOT_CALL");
    },
  });
  const droppedRes = await handler(
    new Request(
      `http://test/api/game/item?runId=${encodeURIComponent(run.id)}&itemId=jade_slip`,
      { headers: { "x-installation-id": installId } },
    ),
  );
  expect(droppedRes.status).toBe(422);
  db.close();
});
