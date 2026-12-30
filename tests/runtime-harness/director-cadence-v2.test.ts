import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import { decideNpc } from "../../src/runtime-harness/npc";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-cadence-v2-"));
  cpSync("stories/fixture", root, { recursive: true });
  return root;
}

function editJson(root: string, relative: string, edit: (value: any) => void): void {
  const path = join(root, relative);
  const value = JSON.parse(readFileSync(path, "utf8"));
  edit(value);
  writeFileSync(path, JSON.stringify(value));
}

test("directorCadence onLocationChange wakes Director with incremental world_log, relocates NPC, and delivers private TTL stageDirection", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.directorCadence = {
      onLocationChange: true,
    };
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

  const directorInputs: any[] = [];
  const npcInputs: Record<string, any> = [];

  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      const input = request.input as any;
      directorInputs.push(input);
      if (directorInputs.length === 1) {
        return {
          eventIds: [],
          awakenCharacterIds: [],
          relocations: [
            { characterId: "chief", toLocationId: "ancestral_hall" },
          ],
          characterDirections: [
            {
              characterId: "chief",
              objective: "阻止玩家发现供桌下的染血账册",
              guidance: "表面冷静寒暄，暗中把玩家引回村口",
              ttlTurns: 2,
            },
          ],
          directorNotes: "玩家刚进祠堂，已安排村长先手阻拦。",
        } as T;
      }
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "继续观察。",
      } as T;
    }
    const input = request.input as { character: { id: string } };
    npcInputs[input.character.id] = input;
    return {
      characterId: input.character.id,
      speech: `${input.character.id} 回应了你。`,
      belief: {
        summary: "玩家似乎在试探我的底细",
        tags: ["suspicion"],
      },
    } as T;
  };

  // Turn 1: inspect village_gate -> NO location change -> 0 Director calls, 0 NPC calls
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "t1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "village_gate" },
    model,
  });
  expect(directorInputs).toHaveLength(0);

  // Turn 2: move to ancestral_hall -> triggers directorCadence!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "t2",
    expectedTurn: 1,
    action: { type: "move", to: "ancestral_hall" },
    model,
  });
  expect(directorInputs).toHaveLength(1);
  // Director received incremental world_log including Turn 1 inspect!
  expect(
    directorInputs[0].recentWorldLog.some(
      (entry: { actionType: string }) => entry.actionType === "inspect",
    ),
  ).toBe(true);
  // Chief was relocated to ancestral_hall
  expect(store.loadRun(run.id).characterLocations.chief).toBe("ancestral_hall");

  // Turn 3: talk to chief -> chief receives private stageDirection + groundTruth; belief stored as 'inference'
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "t3",
    expectedTurn: 2,
    action: { type: "talk", characterId: "chief", text: "供桌下面有什么？" },
    model,
  });
  expect(npcInputs.chief.stageDirection?.objective).toBe(
    "阻止玩家发现供桌下的染血账册",
  );
  expect(npcInputs.chief.groundTruth?.locationId).toBe("ancestral_hall");
  // Director notes must NEVER leak into NPC input!
  expect(JSON.stringify(npcInputs.chief)).not.toContain("已安排村长先手阻拦");

  // Verify belief stored as 'inference' (never 'experienced')
  const beliefRow = db
    .query<{ kind: string }, [string]>(
      "SELECT kind FROM memories WHERE run_id = ? AND id LIKE '%:belief:chief'",
    )
    .get(run.id);
  expect(beliefRow?.kind).toBe("inference");

  // Turn 4: call lin_qiu -> lin_qiu MUST NOT see chief's stageDirection!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "t4",
    expectedTurn: 3,
    action: { type: "phone.call", characterId: "lin_qiu" },
    model,
  });
  expect(npcInputs.lin_qiu.stageDirection).toBeUndefined();
  expect(JSON.stringify(npcInputs.lin_qiu)).not.toContain("阻止玩家发现供桌下的染血账册");

  // Turn 5: move back to village_gate -> second Director cycle receives previous directorNotes & only NEW logs!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "t5",
    expectedTurn: 4,
    action: { type: "move", to: "village_gate" },
    model,
  });
  expect(directorInputs).toHaveLength(2);
  expect(directorInputs[1].directorNotes).toBe("玩家刚进祠堂，已安排村长先手阻拦。");
  expect(directorInputs[1].recentWorldLog.map(
    (entry: { turn: number }) => entry.turn,
  )).toEqual([3, 4, 5]);

  // Turn 5: chief's stageDirection (issuedTurn 2, ttl 2 -> expiresAtTurn 4) has now expired!
  expect(store.getActiveCharacterDirection(run.id, "chief", 5)).toBeUndefined();
  db.close();
});

test("a timed-out patrol retains all unread turns after an earlier successful patrol", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.directorCadence = { everyNActions: 2 };
  });
  editJson(root, "story/index.json", (index) => {
    Object.assign(index, { beats: [], events: [], recoveryGoals: [], endings: [] });
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("cadence-timeout-log", story);
  const logs: number[][] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    const input = request.input as { recentWorldLog: { turn: number }[] };
    logs.push(input.recentWorldLog.map(({ turn }) => turn));
    if (logs.length === 2) throw new Error("MODEL_TIMEOUT");
    return { eventIds: [], awakenCharacterIds: [] } as T;
  };
  for (let i = 0; i < 5; i++) {
    await runTurn({
      db, story, runId: run.id, model, expectedTurn: i, requestId: String(i),
      action: { type: "inspect", targetId: "village_gate" },
    });
  }
  expect(logs).toEqual([[1, 2], [3, 4], [3, 4, 5]]);
  expect(store.loadRunEngineState(run.id).lastDirectorLogSeq).toBe(
    store.latestWorldLogSeq(run.id),
  );
  db.close();
});

test("direct interaction excludes the speaking NPC from Director relocations", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.directorCadence = { onInteraction: true };
  });
  editJson(root, "story/index.json", (index) => {
    Object.assign(index, { beats: [], events: [], recoveryGoals: [], endings: [] });
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("anchor-director", story);
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      const plan = {
        eventIds: [], awakenCharacterIds: [],
        relocations: [{ characterId: "lin_qiu", toLocationId: "ancestral_hall" }],
      };
      expect(request.schema.safeParse(plan).success).toBe(false);
      return { ...plan, relocations: [] } as T;
    }
    const { character } = request.input as { character: { id: string } };
    return { characterId: character.id, speech: "我在。" } as T;
  };
  const result = await runTurn({
    db, story, runId: run.id, model, expectedTurn: 0, requestId: "talk",
    action: { type: "talk", characterId: "lin_qiu", text: "在吗？" },
  });
  expect(result.narrative).toContain("林秋: 我在。");
  expect(store.loadRun(run.id).characterLocations.lin_qiu).toBe("village_gate");
  db.close();
});

test("decideNpc rejects mismatched stageDirection or entityLedger ownership", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const chief = await story.loadCharacter("chief");
  const gate = await story.loadLocation("village_gate");
  await expect(
    decideNpc(
      {
        protagonist: story.manifest.protagonist,
        character: chief,
        state: { characterId: "chief", locationId: "village_gate", values: {} },
        memories: [],
        location: gate,
        allowedActions: [{ type: "wait" }],
        stageDirection: {
          characterId: "lin_qiu",
          objective: "泄露测试",
          guidance: "不应通过",
          issuedTurn: 1,
          expiresAtTurn: 3,
        },
      },
      async () => ({ characterId: "chief" }) as any,
    ),
  ).rejects.toThrow("NPC_INPUT_SCOPE_VIOLATION");
});

test("60-turn long session resists forgetting and hallucination with zero cross-character leaks", async () => {
  const root = copiedFixture();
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

  // Move chief to village_gate (already there) and seed a special turn-1 conversation about a silver locket
  let lastChiefMemories: Array<{ summary: string; kind: string }> = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    const input = request.input as {
      character: { id: string };
      memories: Array<{ summary: string; kind: string }>;
    };
    if (input.character.id === "chief") {
      lastChiefMemories = input.memories;
    }
    return {
      characterId: input.character.id,
      speech: "明白了。",
    } as T;
  };

  // Turn 1: mention a unique clue keyword "银质怀表"
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "long-0",
    expectedTurn: 0,
    action: {
      type: "talk",
      characterId: "chief",
      text: "我在井边捡到一块刻字的银质怀表。",
    },
    model,
  });

  // Turns 2..57: 56 turns of mixed deterministic exploration (0 LLM calls!), ending back at village_gate
  for (let turn = 1; turn <= 56; turn += 1) {
    const dest = turn % 2 === 1 ? "ancestral_hall" : "village_gate";
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId: `long-${turn}`,
      expectedTurn: turn,
      action: { type: "move", to: dest },
      model: async () => {
        throw new Error("EXPLORATION_MUST_NOT_CALL_LLM");
      },
    });
  }

  // Turn 58: recent conversation about a lantern
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "long-57",
    expectedTurn: 57,
    action: {
      type: "talk",
      characterId: "chief",
      text: "祠堂门口的红灯笼熄灭了。",
    },
    model,
  });

  // Turn 59: ask about the 58-turn-old "银质怀表" -> BOTH the old keyword (L2 FTS5) AND recent lantern talk (L1) are recalled!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "long-58",
    expectedTurn: 58,
    action: {
      type: "talk",
      characterId: "chief",
      text: "再说说那块银质怀表吧。",
    },
    model,
  });

  const joined = lastChiefMemories.map((m) => m.summary).join("\n");
  expect(joined).toContain("银质怀表");
  expect(joined).toContain("红灯笼");
  expect(joined).not.toContain("失踪者最后在祠堂"); // lin_qiu secret never leaks
  db.close();
});
