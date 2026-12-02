import { expect, test } from "bun:test";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import { checkStory } from "../../scripts/check-story";
import { toGameView, toItemDeviceView } from "../../src/api/view";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";

test("Ashen Frontier 12-zone adventure pack passes story validation and full exploration playthrough", async () => {
  const diagnostics = await checkStory("stories/ashen-frontier");
  expect(diagnostics).toEqual([]);

  const story = await StoryRepository.open("stories/ashen-frontier");
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story, 7);

  let directorCalls = 0;
  let npcCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      directorCalls += 1;
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "推进探索。",
      } as T;
    }
    npcCalls += 1;
    const input = request.input as { character: { id: string } };
    return {
      characterId: input.character.id,
      speech: `${input.character.id} 回应了你的询问。`,
    } as T;
  };

  let turn = 0;
  const step = async (action: Parameters<typeof runTurn>[0]["action"]) => {
    const result = await runTurn({
      db,
      story,
      runId: run.id,
      requestId: `af-${turn}`,
      expectedTurn: turn,
      action,
      model,
    });
    turn += 1;
    return result;
  };

  // 1. Initially 10 confirmed open locations (2 hidden: altar, sunken_vault) and no formal map yet
  const initialView = await toGameView({
    store,
    story,
    run: store.loadRun(run.id),
    assetUrl: (p) => p,
  });
  expect(initialView.confirmedMap.nodes).toHaveLength(10);
  expect(initialView.confirmedMap.image).toBeUndefined();
  expect(initialView.phone).toBeUndefined();

  // 2. Search starting archive item frontier_chronicle (0 NPC calls!)
  await step({ type: "item.search", itemId: "frontier_chronicle", query: "钟楼" });
  expect(npcCalls).toBe(0);
  const chronicleView = await toItemDeviceView({
    store,
    story,
    run: store.loadRun(run.id),
    itemId: "frontier_chronicle",
  });
  expect(chronicleView.archive?.discoveredPages.map((p) => p.id)).toEqual([
    "bell_chronicle",
  ]);

  // 3. Visit tavern, take ember_lantern
  await step({ type: "move", to: "tavern" });
  await step({ type: "take", itemId: "ember_lantern" });
  expect(npcCalls).toBe(0);

  // 4. Visit market, take frontier_map & brass_chime -> formal map unlocks!
  await step({ type: "move", to: "market" });
  await step({ type: "take", itemId: "frontier_map" });
  await step({ type: "take", itemId: "brass_chime" });
  const mappedView = await toGameView({
    store,
    story,
    run: store.loadRun(run.id),
    assetUrl: (p) => p,
  });
  expect(mappedView.confirmedMap.image).toBe("assets/frontier-map.svg");

  // 5. Ring brass_chime to contact su_wan remotely -> wakes su_wan!
  const chimeResult = await step({
    type: "item.communicate",
    itemId: "brass_chime",
    characterId: "su_wan",
    mode: "message",
    text: "请问沉湖地窖的钥匙在哪？",
  });
  expect(npcCalls).toBeGreaterThanOrEqual(1);
  expect(chimeResult.narrative.join("\n")).toContain("su_wan");

  // 6. Explore north_gate -> watchtower -> north_gate -> old_bridge -> mill -> take iron_key
  await step({ type: "move", to: "north_gate" });
  await step({ type: "move", to: "watchtower" });
  await step({ type: "move", to: "north_gate" });
  await step({ type: "move", to: "old_bridge" });
  await step({ type: "move", to: "mill" });
  await step({ type: "take", itemId: "iron_key" });

  // 7. Cross back to whisper_woods, use ember_lantern to reveal hidden altar, take star_seal
  await step({ type: "move", to: "old_bridge" });
  await step({ type: "move", to: "whisper_woods" });
  await step({
    type: "use",
    itemId: "ember_lantern",
    targetId: "whisper_woods",
  });
  await step({ type: "move", to: "altar" });
  await step({ type: "take", itemId: "star_seal" });

  // 8. Go to harbor via whisper_woods -> south_trail -> harbor, use iron_key to reveal sunken_vault
  await step({ type: "move", to: "whisper_woods" });
  await step({ type: "move", to: "south_trail" });
  await step({ type: "move", to: "harbor" });
  await step({ type: "use", itemId: "iron_key", targetId: "harbor" });

  // 9. Enter sunken_vault (all 12 locations now confirmed!), use star_seal -> reach ending dawn_over_ashes!
  await step({ type: "move", to: "sunken_vault" });
  const vaultView = await toGameView({
    store,
    story,
    run: store.loadRun(run.id),
    assetUrl: (p) => p,
  });
  expect(vaultView.confirmedMap.nodes).toHaveLength(12);

  await step({
    type: "use",
    itemId: "star_seal",
    targetId: "sunken_vault",
  });
  const finalRun = store.loadRun(run.id);
  expect(finalRun.endingId).toBe("dawn_over_ashes");
  expect(directorCalls).toBeGreaterThan(0);
  db.close();
});
