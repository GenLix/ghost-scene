import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import { createJsonCaller } from "../../src/ai/json-caller";
import { stagePerceptions } from "../../src/core/perception";
import { planDirectorCadence } from "../../src/runtime-harness/director";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { StoryRepository } from "../../src/story/repository";

function copiedAshenFrontier(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-tuning-v2-"));
  cpSync("stories/ashen-frontier", root, { recursive: true });
  return root;
}

function editJson(root: string, relative: string, edit: (value: any) => void): void {
  const path = join(root, relative);
  const value = JSON.parse(readFileSync(path, "utf8"));
  edit(value);
  writeFileSync(path, JSON.stringify(value));
}

test("zero-actor ambient story.event uses low importance (35) while beats and actor events keep 90", () => {
  const ambient = stagePerceptions(
    1,
    {
      id: "r:1:story:mist_drift",
      type: "story.event",
      source: "event",
      eventId: "mist_drift",
      actorIds: [],
      locationId: "tavern",
      summary: "河雾掠过。",
      narrative: ["一阵湿冷河雾掠过。"],
    },
    [{ characterId: "su_wan", locationId: "tavern" }],
  );
  const beat = stagePerceptions(
    1,
    {
      id: "r:1:beat:enter_vault",
      type: "story.event",
      source: "beat",
      eventId: "enter_vault",
      actorIds: [],
      locationId: "sunken_vault",
      summary: "踏入沉湖地窖",
      narrative: ["你踏入沉湖地窖。"],
    },
    [{ characterId: "su_wan", locationId: "sunken_vault" }],
  );

  expect(ambient[0]?.importance).toBe(35);
  expect(beat[0]?.importance).toBe(90);
});

test("Director receives grounded character names/homeLocations/progress and everyNActions defers during direct talk", async () => {
  const root = copiedAshenFrontier();
  editJson(root, "manifest.json", (manifest) => {
    manifest.directorCadence = {
      onLocationChange: false,
      everyNActions: 2,
      onInteraction: false,
      onWait: true,
    };
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story, 7);

  const directorInputs: any[] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      directorInputs.push(request.input);
      return {
        eventIds: [],
        awakenCharacterIds: [],
        relocations: [],
        characterDirections: [],
        directorNotes: "一切正常。",
      } as T;
    }
    const input = request.input as { character: { id: string } };
    return { characterId: input.character.id, speech: "没听说过。" } as T;
  };

  // Turn 1: move to tavern (actionsSinceDirector becomes 1)
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "dt-1",
    expectedTurn: 0,
    action: { type: "move", to: "tavern" },
    model,
  });
  expect(directorInputs).toHaveLength(0);

  // Turn 2: direct talk to su_wan -> actionsSinceDirector reaches 2, MUST defer cadence during talk!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "dt-2",
    expectedTurn: 1,
    action: { type: "talk", characterId: "su_wan", text: "这里有金龙赌坊吗？" },
    model,
  });
  expect(directorInputs).toHaveLength(0);

  // Turn 3: inspect tavern -> now deferred cadence fires with rich grounded worldState!
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "dt-3",
    expectedTurn: 2,
    action: { type: "inspect", targetId: "tavern" },
    model,
  });
  expect(directorInputs).toHaveLength(1);
  expect(directorInputs[0].worldState.characters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "su_wan",
        name: "苏晚",
        homeLocationId: "tavern",
        currentLocationId: "tavern",
      }),
    ]),
  );
  expect(directorInputs[0].worldState.playerInventoryIds).toContain(
    "frontier_chronicle",
  );
  expect(directorInputs[0].worldState.confirmedLocationIds).toContain("tavern");
  db.close();
});

test("random ambient events respect chance gate and remote item.communicate never wakes unrelated local bystanders", async () => {
  const root = copiedAshenFrontier();
  editJson(root, "manifest.json", (manifest) => {
    manifest.directorCadence = {
      onLocationChange: false,
      onWait: false,
    };
  });
  editJson(root, "story/index.json", (index) => {
    index.events = index.events.map((event: any) =>
      event.trigger?.type === "random"
        ? { ...event, trigger: { ...event.trigger, chance: 20 } }
        : event,
    );
  });

  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun(crypto.randomUUID(), story, 42);

  // Run 20 exploration steps -> with chance: 20, random events should NOT fire every single turn
  let ambientHits = 0;
  for (let turn = 0; turn < 20; turn += 1) {
    const dest = turn % 2 === 0 ? "market" : "crossroads";
    const result = await runTurn({
      db,
      story,
      runId: run.id,
      requestId: `chance-${turn}`,
      expectedTurn: turn,
      action: { type: "move", to: dest },
      model: async () => {
        throw new Error("NO_LLM_ON_EXPLORE");
      },
    });
    if (result.events.some((e) => e.type === "story.event")) {
      ambientHits += 1;
    }
  }
  expect(ambientHits).toBeGreaterThan(0);
  expect(ambientHits).toBeLessThan(12);

  // Now pick up brass_chime at market (where smith_zhou is present) and communicate with su_wan remotely
  // Even if chance is 100%, smith_zhou MUST NOT be woken by an ambient event during remote item.communicate!
  const root100 = copiedAshenFrontier();
  editJson(root100, "manifest.json", (manifest) => {
    manifest.directorCadence = { onLocationChange: false };
  });
  const story100 = await StoryRepository.open(root100);
  const db100 = openDatabase(":memory:");
  const store100 = createSqliteStore(db100);
  const run100 = await store100.getOrCreateRun(crypto.randomUUID(), story100, 42);
  await runTurn({
    db: db100,
    story: story100,
    runId: run100.id,
    requestId: "m1",
    expectedTurn: 0,
    action: { type: "move", to: "market" },
    model: async () => {
      throw new Error("NO_LLM");
    },
  });
  await runTurn({
    db: db100,
    story: story100,
    runId: run100.id,
    requestId: "m2",
    expectedTurn: 1,
    action: { type: "take", itemId: "brass_chime" },
    model: async () => {
      throw new Error("NO_LLM");
    },
  });

  const woken: string[] = [];
  await runTurn({
    db: db100,
    story: story100,
    runId: run100.id,
    requestId: "m3",
    expectedTurn: 2,
    action: {
      type: "item.communicate",
      itemId: "brass_chime",
      characterId: "su_wan",
      mode: "message",
      text: "苏晚你好",
    },
    model: async <T>(request: ModelRequest<T>) => {
      const id = (request.input as { character: { id: string } }).character.id;
      woken.push(id);
      return { characterId: id, speech: "收到。" } as T;
    },
  });
  expect(woken).toEqual(["su_wan"]);
  db.close();
  db100.close();
});

test("planDirectorCadence constrains eventIds/characters/locations in JSON Schema so callJson retries invalid seq IDs", async () => {
  let attempts = 0;
  let capturedSystem = "";
  const caller = createJsonCaller({
    baseUrl: "https://model.example/v1/",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 1_000,
    maxRetries: 1,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      attempts += 1;
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: string }>;
      };
      if (attempts === 1) {
        capturedSystem = body.messages[0]!.content;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  eventIds: ["seq:24"],
                  awakenCharacterIds: [],
                  relocations: [],
                  characterDirections: [],
                  directorNotes: "误填了日志序号",
                }),
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                eventIds: [],
                awakenCharacterIds: [],
                relocations: [],
                characterDirections: [],
                directorNotes: "已修正为空事件列表。",
              }),
            },
          },
        ],
      });
    }) as unknown as typeof fetch,
  });

  const result = await planDirectorCadence(
    {
      protagonist: {
        id: "player",
        name: "陆远行",
        background: "旅人",
        abilities: [],
        relationships: [],
      },
      cadenceReason: "action_interval",
      worldState: {
        turn: 24,
        phaseId: "explore",
        currentLocationId: "altar",
        flags: {},
        completedBeatIds: [],
        confirmedLocationIds: ["altar"],
        playerInventoryIds: [],
        characterLocations: { hermit_mo: "altar" },
        characters: [
          {
            id: "hermit_mo",
            name: "墨老",
            homeLocationId: "altar",
            currentLocationId: "altar",
          },
        ],
        blockedCharacterIds: [],
        validLocations: [{ id: "altar", name: "荒野星坛" }],
      },
      recentWorldLog: [
        {
          seq: 24,
          turn: 24,
          actionType: "take",
          locationId: "altar",
          summary: "player took star_seal",
        },
      ],
      activeDirections: [],
      directorNotes: "",
      eligibleEvents: [],
    },
    caller,
  );

  expect(attempts).toBe(2);
  expect(result.eventIds).toEqual([]);
  expect(result.directorNotes).toBe("已修正为空事件列表。");
  expect(capturedSystem).toContain('"maxItems":0');
});

test("planDirectorCadence emits enum whitelists for non-empty eligibleEvents and excludes blocked characters from relocations", async () => {
  let attempts = 0;
  let capturedSystem = "";
  const caller = createJsonCaller({
    baseUrl: "https://model.example/v1/",
    apiKey: "test-key",
    model: "test-model",
    timeoutMs: 1_000,
    maxRetries: 1,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      attempts += 1;
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: string }>;
      };
      if (attempts === 1) {
        capturedSystem = body.messages[0]!.content;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  eventIds: ["evt_ash_wind"],
                  awakenCharacterIds: [],
                  relocations: [{ characterId: "hermit_mo", toLocationId: "crossroads" }],
                  characterDirections: [],
                  directorNotes: "误迁移了被锁定角色",
                }),
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                eventIds: ["evt_ash_wind"],
                awakenCharacterIds: [],
                relocations: [{ characterId: "su_wan", toLocationId: "crossroads" }],
                characterDirections: [],
                directorNotes: "已修正迁移目标。",
              }),
            },
          },
        ],
      });
    }) as unknown as typeof fetch,
  });

  const result = await planDirectorCadence(
    {
      protagonist: {
        id: "player",
        name: "陆远行",
        background: "旅人",
        abilities: [],
        relationships: [],
      },
      cadenceReason: "action_interval",
      worldState: {
        turn: 10,
        phaseId: "explore",
        currentLocationId: "crossroads",
        flags: {},
        completedBeatIds: [],
        confirmedLocationIds: ["crossroads", "altar"],
        playerInventoryIds: [],
        characterLocations: { su_wan: "inn", hermit_mo: "altar" },
        characters: [
          {
            id: "su_wan",
            name: "苏晚",
            homeLocationId: "inn",
            currentLocationId: "inn",
          },
          {
            id: "hermit_mo",
            name: "墨老",
            homeLocationId: "altar",
            currentLocationId: "altar",
          },
        ],
        blockedCharacterIds: ["hermit_mo"],
        validLocations: [
          { id: "crossroads", name: "灰烬十字路口" },
          { id: "inn", name: "余烬客栈" },
          { id: "altar", name: "荒野星坛" },
        ],
      },
      recentWorldLog: [],
      activeDirections: [],
      directorNotes: "",
      eligibleEvents: [
        {
          id: "evt_ash_wind",
          summary: "灰风掠过路口",
          actorIds: [],
        },
      ],
    },
    caller,
  );

  expect(attempts).toBe(2);
  expect(result.eventIds).toEqual(["evt_ash_wind"]);
  expect(result.relocations).toEqual([
    { characterId: "su_wan", toLocationId: "crossroads" },
  ]);
  expect(capturedSystem).toContain('"enum":["evt_ash_wind"]');
});

test("patrol cannot preempt phase or stagnation triggers or wake bystanders during exploration", async () => {
  const root = copiedAshenFrontier();
  editJson(root, "manifest.json", (manifest) => { manifest.directorCadence = { everyNActions: 1 }; });
  editJson(root, "story/index.json", ({ events }) => {
    events[0].trigger = { type: "phase_entry" };
    delete events[1].trigger;
    events[2].forced = false;
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await createSqliteStore(db).getOrCreateRun("patrol", story, 0);
  let received: unknown;
  await runTurn({
    db, story, runId: run.id, expectedTurn: 0, requestId: "passive",
    action: { type: "move", to: "tavern" },
    model: async <T>(req: ModelRequest<T>) => {
      const input = req.input as { allowAwaken: boolean; eligibleEvents: { id: string }[] };
      received = {
        ids: input.eligibleEvents.map((e) => e.id),
        allowAwaken: input.allowAwaken,
        canInterrupt: req.schema.safeParse({ eventIds: [], awakenCharacterIds: ["su_wan"] }).success,
      };
      return { eventIds: [], awakenCharacterIds: [] } as T;
    },
  });
  expect(received).toEqual({ ids: ["mist_drift"], allowAwaken: false, canInterrupt: false });
  db.close();
});

test("scene device use creates a silent witness without waking bystanders", async () => {
  const story = await StoryRepository.open("stories/ashen-frontier");
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await store.getOrCreateRun("scene-use", story, 0);
  db.query("UPDATE characters SET location_id = 'crossroads' WHERE run_id = ? AND character_id = 'su_wan'").run(run.id);
  await runTurn({
    db, story, runId: run.id, expectedTurn: 0, requestId: "read-waystone",
    action: { type: "use", itemId: "waystone_stele" },
    model: async () => { throw new Error("unexpected bystander response"); },
  });
  expect(store.loadRun(run.id).flags.stele_examined).toBe(true);
  expect(store.listEntityLedger(run.id, "su_wan").some((e) => e.entityId === "waystone_stele")).toBe(true);
  db.close();
});

test("a common random event does not promote a rare candidate past its chance gate", async () => {
  const root = copiedAshenFrontier();
  editJson(root, "story/index.json", ({ events }) => {
    events[0].trigger = { type: "random", chance: 1, weight: 999 };
    events[1].trigger = { type: "random", chance: 100, weight: 1 };
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  // The deterministic chance roll for seed 0 and turn 1 is 11.
  const run = await store.getOrCreateRun("random-gate", story, 0);
  const result = await runTurn({
    db, story, runId: run.id, expectedTurn: 0, requestId: "draw",
    action: { type: "inspect", targetId: "crossroads" },
    model: async () => { throw new Error("unexpected model"); },
  });
  expect(result.events.flatMap((e) => e.type === "story.event" ? [e.eventId] : [])).toEqual(["mist_drift"]);
  expect(store.loadRunRandomState(run.id).cursor).toBe(1);
  db.close();
});

test("after a long gap the bounded Director window includes the latest completed turns in order", async () => {
  const root = copiedAshenFrontier();
  editJson(root, "manifest.json", (manifest) => { manifest.directorCadence = { everyNActions: 55 }; });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await createSqliteStore(db).getOrCreateRun("long-gap", story, 0);
  const logs: number[][] = [];
  for (let turn = 1; turn <= 55; turn++) {
    await runTurn({
      db, story, runId: run.id, expectedTurn: turn - 1, requestId: String(turn),
      action: { type: "inspect", targetId: "crossroads" },
      model: async <T>(req: ModelRequest<T>) => {
        const input = req.input as { recentWorldLog: { turn: number }[] };
        logs.push(input.recentWorldLog.map((e) => e.turn));
        return { eventIds: [], awakenCharacterIds: [] } as T;
      },
    });
  }
  expect(logs).toEqual([Array.from({ length: 51 }, (_, i) => i + 5)]);
  db.close();
});
