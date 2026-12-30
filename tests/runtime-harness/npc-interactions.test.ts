import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import type { PlayerAction } from "../../src/contracts";
import { toGameView } from "../../src/api/view";
import { stagePerceptions } from "../../src/core/perception";
import { planDirectorCadence, type DirectorCadenceInput } from "../../src/runtime-harness/director";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";

function writeJson(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data, null, 2));
}

function buildMultiNpcStory(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-npc-interact-"));
  for (const dir of [
    "world",
    "characters",
    "story/beats",
    "story/events",
    "assets",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  writeFileSync(join(root, "assets/map.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");

  writeJson(join(root, "manifest.json"), {
    id: "npc_interact_story",
    title: "NPC Interaction Test",
    version: "1",
    protagonist: {
      id: "player",
      name: "旅人",
      background: "外来者",
      abilities: ["观察"],
      relationships: [],
    },
    initialLocationId: "square",
    initialPhaseId: "explore",
    initialConfirmedLocationIds: ["square", "tavern", "tower"],
    capabilities: { map: true, inventory: true },
    directorCadence: {
      onLocationChange: false,
      everyNActions: 1,
      onWait: true,
    },
    timeCycle: {
      periods: ["晨", "夜"],
      turnsPerPeriod: 6,
    },
    itemsFile: "items.json",
    initialItemHolders: [],
    assets: ["assets/map.svg"],
  });

  writeJson(join(root, "items.json"), []);

  writeJson(join(root, "world/index.json"), {
    formalMapImage: "assets/map.svg",
    formalMapConditions: [],
    locations: [
      { id: "square", file: "world/square.json", name: "广场", exits: ["tavern", "tower"] },
      { id: "tavern", file: "world/tavern.json", name: "酒馆", exits: ["square"] },
      { id: "tower", file: "world/tower.json", name: "钟楼", exits: ["square"] },
    ],
  });

  const allChars = ["alice", "bob", "carol", "dave", "clerk"];
  for (const loc of [
    { id: "square", name: "广场", exits: ["tavern", "tower"] },
    { id: "tavern", name: "酒馆", exits: ["square"] },
    { id: "tower", name: "钟楼", exits: ["square"] },
  ]) {
    writeJson(join(root, `world/${loc.id}.json`), {
      id: loc.id,
      name: loc.name,
      description: `${loc.name}描述`,
      exits: loc.exits,
      visibleCharacterIds: allChars,
      itemIds: [],
    });
  }

  writeJson(join(root, "characters/index.json"), {
    characters: [
      { id: "alice", file: "characters/alice.json", initialLocationId: "tavern", mode: "ai" },
      { id: "bob", file: "characters/bob.json", initialLocationId: "tavern", mode: "ai" },
      { id: "carol", file: "characters/carol.json", initialLocationId: "tavern", mode: "ai" },
      { id: "dave", file: "characters/dave.json", initialLocationId: "tower", mode: "ai" },
      { id: "clerk", file: "characters/clerk.json", initialLocationId: "tavern", mode: "scripted" },
    ],
  });

  for (const [id, name, loc] of [
    ["alice", "爱丽丝", "tavern"],
    ["bob", "鲍勃", "tavern"],
    ["carol", "卡罗尔", "tavern"],
    ["dave", "戴夫", "tower"],
  ] as const) {
    writeJson(join(root, `characters/${id}.json`), {
      id,
      name,
      mode: "ai",
      publicDescription: `${name}的公开印象`,
      profile: `${name}的完整人设`,
      goals: ["观察局势"],
      abilities: ["交谈"],
      relationships: [],
      initialLocationId: loc,
      initialMemories: [],
    });
  }

  writeJson(join(root, "characters/clerk.json"), {
    id: "clerk",
    name: "店员",
    mode: "scripted",
    publicDescription: "酒馆柜台店员",
    profile: "功能型店员",
    goals: ["售货"],
    abilities: ["收银"],
    relationships: [],
    initialLocationId: "tavern",
    initialMemories: [],
    scripted: {
      greeting: "欢迎光临",
      fallbackReply: "本店只售饮料",
      rules: [],
    },
  });

  writeJson(join(root, "story/index.json"), {
    phases: [{ id: "explore" }],
    beats: [],
    events: [],
    recoveryGoals: [],
    endings: [],
  });

  return root;
}

const privateMeeting = {
  kind: "memory_exchange",
  locationId: "tavern",
  actorIds: ["alice", "bob"],
  allowSecrets: true,
  eavesdropped: false,
  summary: "两人商议暗号雨燕",
  dialogue: "暗号是雨燕。",
};

async function meetingFixture(alice: Record<string, unknown> = {}) {
  const root = buildMultiNpcStory();
  const file = join(root, "characters/alice.json");
  writeJson(file, { ...JSON.parse(readFileSync(file, "utf8")), ...alice });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("meeting", story, 17);
  const play = (
    turn: number,
    action: PlayerAction,
    interactions: typeof privateMeeting[] = [],
  ) => runTurn({
    db, story, runId: run.id, requestId: String(turn), expectedTurn: turn - 1, action,
    model: async <T>(request: ModelRequest<T>) => {
      if (request.purpose !== "director") throw new Error("unexpected NPC call");
      return { eventIds: [], awakenCharacterIds: [], npcInteractions: interactions } as T;
    },
  });
  const memories = (id: string) => db
    .query<{ summary: string; event_id: string }, [string, string]>(
      "SELECT summary, event_id FROM memories WHERE run_id = ? AND character_id = ?",
    )
    .all(run.id, id);
  const seed = (tags: string[]) => store.insertMemories(run.id, [{
    id: "seed", characterId: "alice", eventId: "seed:alice", kind: "experienced",
    turn: 0, locationId: "tower", summary: "塔底有一块蓝宝石",
    importance: 95, credibility: 100, tags,
  }]);
  return { story, db, store, run, play, memories, seed };
}

test("inspect without publicDescription never falls back to the private profile", async () => {
  const { db, play } = await meetingFixture({ publicDescription: undefined });
  await play(1, { type: "move", to: "tavern" });
  const result = await play(2, { type: "inspect", targetId: "alice" });
  expect(result.narrative.join("")).toContain("爱丽丝");
  expect(result.narrative.join("")).not.toContain("完整人设");
  db.close();
});

test("a private meeting masks both fields in the player view, witness memories and ledger", async () => {
  const { db, store, story, run, play, memories } = await meetingFixture();
  await play(1, { type: "move", to: "tavern" }, [privateMeeting]);
  expect(JSON.stringify(memories("alice"))).toContain("暗号是雨燕");
  expect(JSON.stringify(memories("bob"))).toContain("暗号是雨燕");
  expect(JSON.stringify(memories("carol"))).not.toContain("雨燕");
  expect(JSON.stringify(store.listEntityLedger(run.id, "carol"))).not.toContain("雨燕");
  const view = await toGameView({
    store, story, run: store.loadRun(run.id), assetUrl: (path) => path,
  });
  expect(view.narrative.join("")).toContain("密谈");
  expect(JSON.stringify(view)).not.toContain("雨燕");
  const publicResult = await play(2, { type: "inspect", targetId: "tavern" }, [
    { ...privateMeeting, eavesdropped: true },
  ]);
  expect(publicResult.narrative.join("")).toContain("暗号是雨燕");
  expect(JSON.stringify(memories("carol"))).toContain("暗号是雨燕");
  db.close();
});

test("a private_only tag alone prevents automatic gossip and explicit exchange", async () => {
  const { db, play, seed, memories } = await meetingFixture();
  seed(["private_only"]);
  await play(1, { type: "inspect", targetId: "square" }, [privateMeeting]);
  expect(JSON.stringify(memories("bob"))).not.toContain("蓝宝石");
  expect(JSON.stringify(memories("carol"))).not.toContain("蓝宝石");
  db.close();
});

test("exchange, overhearing and gossip remember the same original event only once", async () => {
  const { db, play, store, run, seed, memories } = await meetingFixture();
  seed(["clue"]);
  store.insertMemories(run.id, [{
    id: "second-witness", characterId: "carol", eventId: "seed:alice", kind: "witnessed",
    turn: 0, locationId: "tower", summary: "卡罗尔也看见了蓝宝石",
    importance: 95, credibility: 90, tags: ["clue"],
  }]);
  for (const turn of [1, 2, 3]) {
    await play(turn, { type: "inspect", targetId: "square" }, [
      { ...privateMeeting, allowSecrets: false, eavesdropped: true },
    ]);
  }
  for (const id of ["alice", "bob", "carol"]) {
    expect(memories(id).filter((m) => m.summary.includes("蓝宝石"))).toHaveLength(1);
  }
  expect(memories("bob").some((m) => m.event_id.startsWith("exchange:"))).toBe(true);
  db.close();
});

test("a former eavesdropper does not receive the same secret again as a participant", async () => {
  const { db, play, seed, memories } = await meetingFixture();
  seed(["secret"]);
  await play(1, { type: "inspect", targetId: "square" }, [{ ...privateMeeting, eavesdropped: true }]);
  await play(2, { type: "inspect", targetId: "square" }, [{ ...privateMeeting, actorIds: ["alice", "carol"] }]);
  expect(memories("carol").filter((m) => m.summary.includes("蓝宝石"))).toHaveLength(1);
  db.close();
});

test("private calls and device messages are not candidates for autonomous NPC transfers", async () => {
  const { db, store, run, play, memories } = await meetingFixture();
  for (const event of [
    { id: "incoming", type: "phone.used", actorId: "player", action: "message", target: "alice", text: "私人消息" },
    { id: "device", type: "item.device_used", actorId: "player", itemId: "radio", action: "message", target: "alice", text: "私人电报" },
    { id: "reply", type: "character.spoke", actorId: "alice", channel: "phone.call", text: "私人回复" },
  ] as const) {
    store.insertMemories(run.id, stagePerceptions(0, event, [{ characterId: "alice", locationId: "tavern" }]));
  }
  for (const turn of [1, 2, 3]) {
    await play(turn, { type: "inspect", targetId: "square" }, [{ ...privateMeeting, eavesdropped: true }]);
  }
  expect(memories("alice").filter((m) => m.summary.includes("私人"))).toHaveLength(3);
  expect(JSON.stringify(memories("bob"))).not.toContain("私人");
  expect(JSON.stringify(memories("carol"))).not.toContain("私人");
  db.close();
});

test("an off-screen exchange initializes the participants once without waking them", async () => {
  const { db, play, memories } = await meetingFixture({
    initialMemories: [{
      summary: "地窖的第三块砖", importance: 95, credibility: 100, tags: ["secret"],
    }],
  });
  for (const turn of [1, 2]) {
    await play(turn, { type: "inspect", targetId: "square" }, [privateMeeting]);
  }
  expect(memories("bob").filter((m) => m.summary.includes("第三块砖"))).toHaveLength(1);
  expect(memories("alice").filter((m) => m.summary.includes("第三块砖"))).toHaveLength(1);
  expect(JSON.stringify(memories("carol"))).not.toContain("第三块砖");
  expect(db.query("SELECT character_id FROM characters WHERE initialized = 1 ORDER BY character_id").all())
    .toEqual([{ character_id: "alice" }, { character_id: "bob" }]);
  db.close();
});

for (const path of ["exchange", "eavesdrop", "gossip"]) {
  test(`a failed ${path} write rolls the entire turn back and permits exactly one retry`, async () => {
    const { db, store, run, play, seed, memories } = await meetingFixture();
    seed(path === "gossip" ? ["clue"] : ["secret"]);
    const attempt = () => play(1, { type: "inspect", targetId: "square" },
      path === "gossip" ? [] : [{ ...privateMeeting, eavesdropped: true }]);
    db.exec(`CREATE TEMP TRIGGER fail_transfer BEFORE INSERT ON memories
      WHEN NEW.event_id LIKE '${path}:%'
      BEGIN SELECT RAISE(ABORT, 'transfer unavailable'); END`);
    await expect(attempt()).rejects.toThrow("transfer unavailable");
    expect(store.loadRun(run.id).turn).toBe(0);
    expect(store.loadCommittedRequest(run.id, "1")).toBeUndefined();
    expect(store.listWorldLogSince(run.id, 0)).toHaveLength(0);
    expect(store.listEntityLedger(run.id, "bob")).toHaveLength(0);
    expect(memories("bob")).toHaveLength(0);
    expect(memories("carol")).toHaveLength(0);
    db.exec("DROP TRIGGER fail_transfer");
    const retry = await attempt();
    expect(await attempt()).toEqual(retry);
    expect(store.loadRun(run.id).turn).toBe(1);
    expect(memories("bob").filter((m) => m.summary.includes("蓝宝石"))).toHaveLength(1);
    db.close();
  });
}

test("Director injects off-screen NPC-to-NPC dialogue: participants experience it, bystander witnesses it, scripted & absent NPCs get 0 memories, 0 extra NPC LLM calls, off-screen player sees no leak", async () => {
  const story = await StoryRepository.open(buildMultiNpcStory());
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("npc-interact-offscreen", story, 7);

  let directorInputSeen: DirectorCadenceInput | undefined;
  let npcCalls = 0;

  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      directorInputSeen = request.input as DirectorCadenceInput;
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        npcInteractions: [
          {
            kind: "dialogue",
            locationId: "tavern",
            actorIds: ["alice", "bob"],
            summary: "爱丽丝与鲍勃在酒馆低声核对昨夜钟楼异响的时间",
            dialogue: "爱丽丝压低声音提醒鲍勃留意钟楼方向，鲍勃点头表示今晚会去查看。",
          },
        ],
        directorNotes: "酒馆内两人私下交换了钟楼线索。",
      } as T;
    }
    npcCalls += 1;
    const npcReq = request.input as { character: { id: string } };
    return {
      characterId: npcReq.character.id,
      speech: "我刚在酒馆听说了钟楼的事。",
      proposedAction: { type: "wait" },
    } as T;
  };

  // Player inspects square (off-screen from tavern). Cadence fires (everyNActions: 1) with allowAwaken: false.
  const res = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "turn-1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "square" },
    model,
  });

  // 1. Director received coLocatedGroups showing alice, bob, carol at tavern (excluding scripted clerk!)
  expect(directorInputSeen?.worldState.coLocatedGroups).toEqual([
    { locationId: "tavern", characterIds: ["alice", "bob", "carol"] },
  ]);

  // 2. Zero NPC LLM calls triggered by the injected NPC-to-NPC interaction
  expect(npcCalls).toBe(0);

  // 3. Event recorded on TurnResult, but off-screen player narrative does NOT leak tavern dialogue
  const interactionEvent = res.events.find((e) => e.type === "npc.interaction");
  expect(interactionEvent).toBeDefined();
  expect(res.narrative.join("\n")).not.toContain("爱丽丝压低声音");

  // 4. Memory isolation & witnessing verification:
  //    - alice & bob (participants): kind = "experienced"
  //    - carol (co-located AI bystander): kind = "witnessed"
  //    - dave (absent AI at tower): 0 memories
  //    - clerk (co-located scripted NPC): 0 memories
  const memsFor = (charId: string) =>
    db
      .query<{ kind: string; summary: string }, [string, string]>(
        "SELECT kind, summary FROM memories WHERE run_id = ? AND character_id = ?",
      )
      .all(run.id, charId);

  const aliceMems = memsFor("alice");
  const bobMems = memsFor("bob");
  const carolMems = memsFor("carol");
  const daveMems = memsFor("dave");
  const clerkMems = memsFor("clerk");

  expect(aliceMems.some((m) => m.kind === "experienced" && m.summary.includes("钟楼异响"))).toBe(true);
  expect(bobMems.some((m) => m.kind === "experienced" && m.summary.includes("钟楼异响"))).toBe(true);
  expect(carolMems.some((m) => m.kind === "witnessed" && m.summary.includes("钟楼异响"))).toBe(true);
  expect(daveMems).toHaveLength(0);
  expect(clerkMems).toHaveLength(0);

  // 5. Entity ledger updated between NPCs so participants & bystander retain structured recall
  const aliceLedgerForBob = store
    .listEntityLedger(run.id, "alice")
    .find((entry) => entry.entityId === "bob");
  const carolLedgerForAlice = store
    .listEntityLedger(run.id, "carol")
    .find((entry) => entry.entityId === "alice");
  expect(aliceLedgerForBob?.knownFacts.some((f) => f.includes("钟楼异响"))).toBe(true);
  expect(carolLedgerForAlice?.knownFacts.some((f) => f.includes("钟楼异响"))).toBe(true);

  // 6. When player later moves to tavern and talks to carol (the bystander), her prompt context includes the witnessed interaction!
  let carolPromptPayload: any;
  const talkModel: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        npcInteractions: [],
        directorNotes: "",
      } as T;
    }
    const payload = request.input as { character: { id: string } };
    if (payload.character.id === "carol") carolPromptPayload = payload;
    return {
      characterId: payload.character.id,
      speech: "我刚才在旁边听见爱丽丝和鲍勃说起钟楼异响了。",
      proposedAction: { type: "wait" },
    } as T;
  };

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "turn-2",
    expectedTurn: 1,
    action: { type: "move", to: "tavern" },
    model: talkModel,
  });
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "turn-3",
    expectedTurn: 2,
    action: { type: "talk", characterId: "carol", text: "酒馆里刚才有人聊起钟楼吗？" },
    model: talkModel,
  });

  expect(
    carolPromptPayload?.memories?.some(
      (m: any) => m.kind === "witnessed" && m.summary.includes("钟楼异响"),
    ),
  ).toBe(true);
});

test("Co-located player overhears Director-injected NPC interaction in narrative with 0 extra NPC LLM calls", async () => {
  const story = await StoryRepository.open(buildMultiNpcStory());
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("npc-interact-onscreen", story, 9);

  let npcCalls = 0;
  let turnNum = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      turnNum += 1;
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        npcInteractions:
          turnNum === 2
            ? [
                {
                  kind: "dialogue",
                  locationId: "tavern",
                  actorIds: ["alice", "bob"],
                  summary: "爱丽丝和鲍勃在吧台边争论今夜是否封锁酒馆后门",
                  dialogue: "爱丽丝坚持今夜把后门闩死，鲍勃则嘀咕着说多此一举。",
                },
              ]
            : [],
        directorNotes: "",
      } as T;
    }
    npcCalls += 1;
    return { characterId: "alice", proposedAction: { type: "wait" } } as T;
  };

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move-tavern",
    expectedTurn: 0,
    action: { type: "move", to: "tavern" },
    model,
  });
  const res = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "inspect-tavern",
    expectedTurn: 1,
    action: { type: "inspect", targetId: "tavern" },
    model,
  });

  expect(npcCalls).toBe(0);
  expect(res.narrative.some((line) => line.includes("爱丽丝坚持今夜把后门闩死"))).toBe(true);
});

test("Director can relocate an NPC into another NPC's room and stage an interaction in the same turn", async () => {
  const story = await StoryRepository.open(buildMultiNpcStory());
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("npc-interact-relocate", story, 11);

  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [{ characterId: "dave", toLocationId: "tavern" }],
        characterDirections: [],
        npcInteractions: [
          {
            kind: "dialogue",
            locationId: "tavern",
            actorIds: ["dave", "alice"],
            summary: "戴夫从钟楼赶到酒馆向爱丽丝报信",
          },
        ],
        directorNotes: "",
      } as T;
    }
    throw new Error("Should not wake NPCs");
  };

  const res = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "reloc-interact",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "square" },
    model,
  });

  expect(res.events.some((e) => e.type === "director.relocated" && e.actorId === "dave")).toBe(true);
  expect(
    res.events.some(
      (e) =>
        e.type === "npc.interaction" &&
        e.actorIds.includes("dave") &&
        e.actorIds.includes("alice"),
    ),
  ).toBe(true);
});

function cadenceFixture(): DirectorCadenceInput {
  return {
    protagonist: {
      id: "player",
      name: "旅人",
      background: "外来者",
      abilities: [],
      relationships: [],
    },
    cadenceReason: "action_interval",
    allowAwaken: false,
    worldState: {
      turn: 5,
      phaseId: "explore",
      currentLocationId: "square",
      flags: {},
      completedBeatIds: [],
      confirmedLocationIds: ["square", "tavern", "tower"],
      playerInventoryIds: [],
      characterLocations: { alice: "tavern", dave: "tower", clerk: "tavern" },
      characters: [
        { id: "alice", name: "爱丽丝", mode: "ai", homeLocationId: "tavern", currentLocationId: "tavern" },
        { id: "dave", name: "戴夫", mode: "ai", homeLocationId: "tower", currentLocationId: "tower" },
        { id: "clerk", name: "店员", mode: "scripted", homeLocationId: "tavern", currentLocationId: "tavern" },
      ],
      blockedCharacterIds: [],
      validLocations: [
        { id: "square", name: "广场" },
        { id: "tavern", name: "酒馆" },
        { id: "tower", name: "钟楼" },
      ],
    },
    recentWorldLog: [],
    activeDirections: [],
    directorNotes: "",
    eligibleEvents: [],
  };

}

test("cadence can wake only a local NPC or an actor of a selected event", async () => {
  const input = cadenceFixture();
  input.allowAwaken = true;
  input.eligibleEvents = [
    { id: "tower", summary: "钟响", actorIds: ["dave"] },
    { id: "tavern", summary: "打烊", actorIds: ["alice"] },
  ];
  const plan = (eventIds: string[], relocate = false) =>
    planDirectorCadence(input, async <T>() => ({
      eventIds, awakenCharacterIds: ["alice"],
      relocations: relocate ? [{ characterId: "alice", toLocationId: "tower" }] : [],
    }) as T);
  await expect(plan([])).rejects.toThrow("MODEL_OUTPUT_INVALID");
  await expect(plan(["tower"])).rejects.toThrow("MODEL_OUTPUT_INVALID");
  expect((await plan(["tavern"])).awakenCharacterIds).toEqual(["alice"]);
  input.worldState.currentLocationId = "tavern";
  expect((await plan([])).awakenCharacterIds).toEqual(["alice"]);
  await expect(plan([], true)).rejects.toThrow("MODEL_OUTPUT_INVALID");
});

test("planDirectorCadence fails closed on non-co-located dialogue, single-actor dialogue, or scripted NPC in npcInteractions", async () => {
  const baseInput = cadenceFixture();
  // 1. Non-co-located actors (alice at tavern, dave at tower)
  await expect(
    planDirectorCadence(baseInput, async <T>() => ({
      eventIds: [],
      awakenCharacterIds: [],
      relocations: [],
      characterDirections: [],
      npcInteractions: [
        { kind: "dialogue", locationId: "tavern", actorIds: ["alice", "dave"], summary: "跨房间对话" },
      ],
      directorNotes: "",
    }) as T),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");

  // 2. Dialogue with only 1 actor
  await expect(
    planDirectorCadence(baseInput, async <T>() => ({
      eventIds: [],
      awakenCharacterIds: [],
      relocations: [],
      characterDirections: [],
      npcInteractions: [
        { kind: "dialogue", locationId: "tavern", actorIds: ["alice"], summary: "自言自语标成对话" },
      ],
      directorNotes: "",
    }) as T),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");

  // 3. Scripted NPC included in npcInteractions
  await expect(
    planDirectorCadence(baseInput, async <T>() => ({
      eventIds: [],
      awakenCharacterIds: [],
      relocations: [],
      characterDirections: [],
      npcInteractions: [
        { kind: "dialogue", locationId: "tavern", actorIds: ["alice", "clerk"], summary: "和脚本店员聊" },
      ],
      directorNotes: "",
    }) as T),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");

  // 4. memory_exchange with only 1 actor fails closed
  await expect(
    planDirectorCadence(baseInput, async <T>() => ({
      eventIds: [],
      awakenCharacterIds: [],
      relocations: [],
      characterDirections: [],
      npcInteractions: [
        {
          kind: "memory_exchange",
          locationId: "tavern",
          actorIds: ["alice"],
          plotPurpose: "单人无法交换记忆",
          summary: "爱丽丝独自整理线索",
        },
      ],
      directorNotes: "",
    }) as T),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");
});

test("Plot-driven memory_exchange relocates NPCs to meet, transfers non-secret memories between participants, blocks secrets, and lets bystander witness", async () => {
  const story = await StoryRepository.open(buildMultiNpcStory());
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("npc-memory-exchange", story, 13);

  // Seed dave (at tower) with one public plot clue and one private secret
  store.insertMemories(run.id, [
    {
      id: "dave-public-clue",
      characterId: "dave",
      eventId: "seed:dave:public",
      kind: "experienced",
      turn: 0,
      locationId: "tower",
      summary: "钟楼顶层铜钟的裂纹正朝酒馆方向回响",
      importance: 85,
      credibility: 100,
      tags: ["clue", "tower"],
    },
    {
      id: "dave-private-secret",
      characterId: "dave",
      eventId: "seed:dave:secret",
      kind: "experienced",
      turn: 0,
      locationId: "tower",
      summary: "戴夫私自藏起了钟楼暗门钥匙",
      importance: 95,
      credibility: 100,
      tags: ["secret", "tower"],
    },
  ]);

  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [{ characterId: "dave", toLocationId: "tavern" }],
        characterDirections: [],
        npcInteractions: [
          {
            kind: "memory_exchange",
            locationId: "tavern",
            actorIds: ["dave", "alice"],
            plotPurpose: "推动钟楼线索汇合，让戴夫把钟楼异常同步给酒馆的爱丽丝",
            summary: "戴夫专程下楼到酒馆，与爱丽丝交换关于钟楼异响的线索",
          },
        ],
        directorNotes: "已安排戴夫赴酒馆与爱丽丝碰头交换钟楼线索。",
      } as T;
    }
    throw new Error("Should not wake NPCs");
  };

  const res = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "plot-exchange-1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "square" },
    model,
  });

  expect(
    res.events.some(
      (e) =>
        e.type === "npc.interaction" &&
        e.kind === "memory_exchange" &&
        e.actorIds.includes("dave") &&
        e.actorIds.includes("alice"),
    ),
  ).toBe(true);

  const memsFor = (charId: string) =>
    db
      .query<{ kind: string; event_id: string; summary: string }, [string, string]>(
        "SELECT kind, event_id, summary FROM memories WHERE run_id = ? AND character_id = ?",
      )
      .all(run.id, charId);

  const aliceMems = memsFor("alice");
  const carolMems = memsFor("carol");
  const clerkMems = memsFor("clerk");

  // Alice experienced the staged exchange AND received Dave's non-secret clue as hearsay, NEVER his secret
  expect(aliceMems.some((m) => m.kind === "experienced" && m.summary.includes("交换关于钟楼异响的线索"))).toBe(true);
  expect(aliceMems.some((m) => m.kind === "hearsay" && m.event_id.startsWith("exchange:") && m.summary.includes("铜钟的裂纹"))).toBe(true);
  expect(aliceMems.some((m) => m.summary.includes("暗门钥匙"))).toBe(false);

  // Carol (bystander at tavern) witnessed the meeting, did NOT receive secret
  expect(carolMems.some((m) => m.kind === "witnessed" && m.summary.includes("交换关于钟楼异响的线索"))).toBe(true);
  expect(carolMems.some((m) => m.summary.includes("暗门钥匙"))).toBe(false);

  // Scripted clerk remains strictly 0 memories
  expect(clerkMems).toHaveLength(0);
});

test("allowSecrets: true transfers secret between participants with contagious secret tag, keeps bystander in the dark by default, and respects private_only lock", async () => {
  const story = await StoryRepository.open(buildMultiNpcStory());
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("npc-secret-exchange", story, 17);

  // Seed dave with a shareable secret AND a private_only hard-locked secret
  store.insertMemories(run.id, [
    {
      id: "dave-shareable-secret",
      characterId: "dave",
      eventId: "seed:dave:secret:shareable",
      kind: "experienced",
      turn: 0,
      locationId: "tower",
      summary: "戴夫曾秘密藏起钟楼暗门备用钥匙",
      importance: 90,
      credibility: 100,
      tags: ["secret", "tower"],
    },
    {
      id: "dave-hard-locked-secret",
      characterId: "dave",
      eventId: "seed:dave:secret:locked",
      kind: "experienced",
      turn: 0,
      locationId: "tower",
      summary: "绝密终局底牌：戴夫才是十年前纵火真凶",
      importance: 99,
      credibility: 100,
      tags: ["secret", "private_only"],
    },
  ]);

  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [{ characterId: "dave", toLocationId: "tavern" }],
        characterDirections: [],
        npcInteractions: [
          {
            kind: "memory_exchange",
            locationId: "tavern",
            actorIds: ["dave", "alice"],
            allowSecrets: true,
            plotPurpose: "戴夫在危机时刻向爱丽丝交底备用钥匙去向",
            summary: "戴夫与爱丽丝在酒馆角落压低声音密谈",
          },
        ],
        directorNotes: "戴夫向爱丽丝秘密交底。",
      } as T;
    }
    throw new Error("Should not wake NPCs");
  };

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "secret-exchange-1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "square" },
    model,
  });

  const memsWithTags = (charId: string) =>
    db
      .query<{ id: string; kind: string; summary: string }, [string, string]>(
        "SELECT id, kind, summary FROM memories WHERE run_id = ? AND character_id = ?",
      )
      .all(run.id, charId)
      .map((row) => ({
        ...row,
        tags: db
          .query<{ tag: string }, [string]>(
            "SELECT tag FROM memory_tags WHERE memory_id = ?",
          )
          .all(row.id)
          .map((t) => t.tag),
      }));

  const aliceMems = memsWithTags("alice");
  const bobMems = memsWithTags("bob");
  const carolMems = memsWithTags("carol");
  const clerkMems = memsWithTags("clerk");

  // 1. Alice received the shareable secret as hearsay AND it carries the contagious "secret" tag
  const receivedSecret = aliceMems.find((m) => m.summary.includes("备用钥匙"));
  expect(receivedSecret).toBeDefined();
  expect(receivedSecret?.kind).toBe("hearsay");
  expect(receivedSecret?.tags).toContain("secret");

  // 2. private_only memory was NEVER transferred even with allowSecrets: true
  expect(aliceMems.some((m) => m.summary.includes("纵火真凶"))).toBe(false);

  // 3. Co-located bystanders (bob, carol) witnessed the hushed meeting, did NOT receive the secret (neither via exchange nor gossip)
  expect(carolMems.some((m) => m.kind === "witnessed" && m.summary.includes("压低声音密谈"))).toBe(true);
  expect(carolMems.some((m) => m.summary.includes("备用钥匙"))).toBe(false);
  expect(bobMems.some((m) => m.summary.includes("备用钥匙"))).toBe(false);

  // 4. Scripted clerk still has 0 memories
  expect(clerkMems).toHaveLength(0);
});

test("allowSecrets: true with eavesdropped: true lets co-located AI bystander overhear the secret while scripted NPC stays at 0 memories", async () => {
  const story = await StoryRepository.open(buildMultiNpcStory());
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("npc-secret-eavesdrop", story, 19);

  store.insertMemories(run.id, [
    {
      id: "alice-secret-note",
      characterId: "alice",
      eventId: "seed:alice:secret",
      kind: "experienced",
      turn: 0,
      locationId: "tavern",
      summary: "爱丽丝在酒窖暗格藏了一封密信",
      importance: 90,
      credibility: 100,
      tags: ["secret", "tavern"],
    },
  ]);

  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        npcInteractions: [
          {
            kind: "memory_exchange",
            locationId: "tavern",
            actorIds: ["alice", "bob"],
            allowSecrets: true,
            eavesdropped: true,
            plotPurpose: "卡罗尔无意中在酒馆撞破爱丽丝与鲍勃的密谈",
            summary: "爱丽丝向鲍勃低声交代酒窖密信一事，却被近旁的卡罗尔听见",
          },
        ],
        directorNotes: "卡罗尔偷听到了酒窖密信的秘密。",
      } as T;
    }
    throw new Error("Should not wake NPCs");
  };

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "secret-eavesdrop-1",
    expectedTurn: 0,
    action: { type: "inspect", targetId: "square" },
    model,
  });

  const memsFor = (charId: string) =>
    db
      .query<{ kind: string; event_id: string; summary: string }, [string, string]>(
        "SELECT kind, event_id, summary FROM memories WHERE run_id = ? AND character_id = ?",
      )
      .all(run.id, charId);

  const bobMems = memsFor("bob");
  const carolMems = memsFor("carol");
  const daveMems = memsFor("dave");
  const clerkMems = memsFor("clerk");

  expect(bobMems.some((m) => m.kind === "hearsay" && m.summary.includes("酒窖暗格藏了一封密信"))).toBe(true);
  expect(
    carolMems.some(
      (m) =>
        m.kind === "hearsay" &&
        m.event_id.startsWith("eavesdrop:") &&
        m.summary.includes("酒窖暗格藏了一封密信"),
    ),
  ).toBe(true);
  // Absent Dave (at tower) and scripted clerk still receive nothing
  expect(daveMems).toHaveLength(0);
  expect(clerkMems).toHaveLength(0);
});

test("planDirectorCadence rejects allowSecrets or eavesdropped on non-memory_exchange interactions", async () => {
  const baseInput: DirectorCadenceInput = {
    protagonist: {
      id: "player",
      name: "旅人",
      background: "外来者",
      abilities: [],
      relationships: [],
    },
    cadenceReason: "action_interval",
    allowAwaken: false,
    worldState: {
      turn: 5,
      phaseId: "explore",
      currentLocationId: "square",
      flags: {},
      completedBeatIds: [],
      confirmedLocationIds: ["square", "tavern"],
      playerInventoryIds: [],
      characterLocations: { alice: "tavern", bob: "tavern" },
      characters: [
        { id: "alice", name: "爱丽丝", mode: "ai", homeLocationId: "tavern", currentLocationId: "tavern" },
        { id: "bob", name: "鲍勃", mode: "ai", homeLocationId: "tavern", currentLocationId: "tavern" },
      ],
      blockedCharacterIds: [],
      validLocations: [
        { id: "square", name: "广场" },
        { id: "tavern", name: "酒馆" },
      ],
    },
    recentWorldLog: [],
    activeDirections: [],
    directorNotes: "",
    eligibleEvents: [],
  };

  await expect(
    planDirectorCadence(baseInput, async <T>() => ({
      eventIds: [],
      awakenCharacterIds: [],
      relocations: [],
      characterDirections: [],
      npcInteractions: [
        {
          kind: "dialogue",
          locationId: "tavern",
          actorIds: ["alice", "bob"],
          allowSecrets: true,
          summary: "非法在普通对话上开启秘密交换",
        },
      ],
      directorNotes: "",
    }) as T),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");

  await expect(
    planDirectorCadence(baseInput, async <T>() => ({
      eventIds: [],
      awakenCharacterIds: [],
      relocations: [],
      characterDirections: [],
      npcInteractions: [
        {
          kind: "activity",
          locationId: "tavern",
          actorIds: ["alice"],
          eavesdropped: true,
          summary: "非法在 activity 上开启偷听",
        },
      ],
      directorNotes: "",
    }) as T),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");
});
