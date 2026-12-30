import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import { toGameView } from "../../src/api/view";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-explore-v2-"));
  cpSync("stories/fixture", root, { recursive: true });
  return root;
}

function editJson(root: string, relative: string, edit: (value: any) => void): void {
  const path = join(root, relative);
  const value = JSON.parse(readFileSync(path, "utf8"));
  edit(value);
  writeFileSync(path, JSON.stringify(value));
}

test("pure exploration (move, inspect, take, drop) makes zero LLM calls, silently witnesses to NPCs, and records world_log", async () => {
  const root = copiedFixture();
  // Remove opening beat so move to ancestral_hall is pure exploration
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);

  let modelCalls = 0;
  const failIfCalled: JsonModel = async () => {
    modelCalls += 1;
    throw new Error("MODEL_SHOULD_NOT_BE_CALLED");
  };

  // 1. Inspect location -> outputs location description, 0 LLM calls
  const inspectLoc = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "village_gate" },
    model: failIfCalled,
  });
  expect(modelCalls).toBe(0);
  expect(inspectLoc.narrative.join("\n")).toContain("雾");
  expect(story.readTrace().filter((path) =>
    path.startsWith("characters/") && path !== "characters/index.json"
  )).toEqual([]);

  // 2. Inspect present character -> outputs public description without leaking private memories, 0 LLM calls
  const inspectChar = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r2",
    expectedTurn: 1,
    action: { type: "inspect", targetId: "chief" },
    model: failIfCalled,
  });
  expect(modelCalls).toBe(0);
  expect(inspectChar.narrative.join("\n")).toContain("村长");
  expect(inspectChar.narrative.join("\n")).not.toContain("chief_only");

  // 3. Move to ancestral_hall -> 0 LLM calls, silent witnessing
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r3",
    expectedTurn: 2,
    action: { type: "move", to: "ancestral_hall" },
    model: failIfCalled,
  });
  expect(modelCalls).toBe(0);

  // Move chief into ancestral_hall to witness take/drop silently
  db.query(
    "UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'chief'",
  ).run(run.id);

  // 4. Take rope in front of chief -> 0 LLM calls, chief silently witnesses!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r4",
    expectedTurn: 3,
    action: { type: "take", itemId: "rope" },
    model: failIfCalled,
  });
  expect(modelCalls).toBe(0);

  // Verify world_log recorded every exploration action
  const logs = store.listWorldLogSince(run.id, 0);
  expect(logs.map((entry) => entry.actionType)).toEqual([
    "inspect",
    "inspect",
    "move",
    "take",
  ]);

  // 5. Now talk to chief -> chief wakes up and ALREADY remembers witnessing the player take the rope!
  let chiefMemoriesSeen: string[] = [];
  const talkModel: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    const input = request.input as {
      character: { id: string };
      memories: Array<{ summary: string }>;
    };
    if (input.character.id === "chief") {
      chiefMemoriesSeen = input.memories.map((m) => m.summary);
    }
    return {
      characterId: input.character.id,
      speech: "我看见你刚把麻绳拿走了。",
    } as T;
  };
  const talkResult = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "r5",
    expectedTurn: 4,
    action: { type: "talk", characterId: "chief", text: "你在看什么？" },
    model: talkModel,
  });
  expect(modelCalls).toBe(1);
  expect(chiefMemoriesSeen.some((s) => s.includes("rope"))).toBe(true);
  expect(talkResult.narrative.join("\n")).toContain("麻绳");
  db.close();
});

test("capabilities.inventory false blocks take/drop/use and marks GameView", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.capabilities.inventory = false;
  });
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story);

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move-hall",
    expectedTurn: 0,
    action: { type: "move", to: "ancestral_hall" },
    model: async () => {
      throw new Error("NO_MODEL");
    },
  });

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "take-blocked",
      expectedTurn: 1,
      action: { type: "take", itemId: "rope" },
      model: async () => {
        throw new Error("NO_MODEL");
      },
    }),
  ).rejects.toThrow("INVENTORY_UNAVAILABLE");

  const view = await toGameView({
    store,
    story,
    run: store.loadRun(run.id),
    assetUrl: (p) => p,
  });
  expect(view.inventoryEnabled).toBe(false);
  expect(view.visibleItems.every((item) => !item.actions.includes("take"))).toBe(true);
  db.close();
});
