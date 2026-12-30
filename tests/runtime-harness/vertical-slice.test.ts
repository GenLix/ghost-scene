import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import {
  runTurn as executeRunTurn,
  type RunTurnInput,
} from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { createSqliteStore } from "../../src/store/sqlite-store";
import { toGameView } from "../../src/api/view";
import {
  getOrCreateRun,
  loadRun,
  loadRunRandomState,
} from "../../src/store/runs";
import { StoryRepository } from "../../src/story/repository";

function runTurn(
  input: Omit<RunTurnInput, "expectedTurn"> & { expectedTurn?: number },
) {
  return executeRunTurn({
    ...input,
    expectedTurn:
      input.expectedTurn ?? loadRun(input.db, input.runId).turn,
  });
}

const quietModel: JsonModel = async <T>(request: ModelRequest<T>) =>
  ({
    characterId: String(
      (request.input as { character?: { id?: string } }).character?.id,
    ),
  }) as T;

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-vertical-story-"));
  cpSync("stories/fixture", root, { recursive: true });
  return root;
}

function editJson(
  root: string,
  relative: string,
  edit: (value: any) => void,
): void {
  const path = join(root, relative);
  const value = JSON.parse(readFileSync(path, "utf8"));
  edit(value);
  writeFileSync(path, JSON.stringify(value));
}

function authoritativeSnapshot(db: Database): Record<string, unknown[]> {
  return Object.fromEntries(
    [
      "runs",
      "run_engine_state",
      "run_random_state",
      "characters",
      "memories",
      "memory_tags",
      "items",
      "turn_requests",
      "discoveries",
    ].map((table) => [
      table,
      db.query(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
}

async function itemOutcomeFixture(
  useOutcomes: Array<Record<string, unknown>>,
): Promise<{
  db: Database;
  runId: string;
  story: StoryRepository;
}> {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialItemHolders = [
      {
        itemId: "rope",
        holder: { type: "location", id: "village_gate" },
      },
    ];
  });
  editJson(root, "world/village_gate.json", (location) => {
    location.itemIds = ["rope"];
  });
  editJson(root, "world/ancestral_hall.json", (location) => {
    location.itemIds = [];
  });
  editJson(root, "items.json", (items) => {
    items.splice(0, items.length, {
      id: "rope",
      name: "麻绳",
      description: "一段结实的麻绳。",
      initialHolder: { type: "location", id: "village_gate" },
      actions: ["take", "use"],
      useTargets: ["chief"],
      useOutcomes,
    });
  });
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, crypto.randomUUID(), story);
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "take-rope",
    action: { type: "take", itemId: "rope" },
    model: quietModel,
  });
  return { db, runId: run.id, story };
}

test("exactly one authored item use outcome applies effects and narrative", async () => {
  const { db, runId, story } = await itemOutcomeFixture([
    {
      targetId: "chief",
      conditions: [{ type: "flag", id: "culprit_bound", equals: false }],
      effects: [
        { type: "set_flag", id: "culprit_bound", value: true },
      ],
      narrative: ["你用麻绳将村长牢牢绑在木椅上。"],
    },
  ]);

  const result = await runTurn({
    db,
    story,
    runId,
    requestId: "bind-chief",
    action: { type: "use", itemId: "rope", targetId: "chief" },
    model: quietModel,
  });

  expect(loadRun(db, runId).flags.culprit_bound).toBe(true);
  expect(result.narrative).toContain("你用麻绳将村长牢牢绑在木椅上。");
});

test("zero matching item outcomes is legal and inert", async () => {
  const { db, runId, story } = await itemOutcomeFixture([
    {
      targetId: "chief",
      conditions: [{ type: "flag", id: "culprit_bound", equals: true }],
      effects: [{ type: "set_flag", id: "unexpected", value: true }],
      narrative: ["不应出现"],
    },
  ]);

  const result = await runTurn({
    db,
    story,
    runId,
    requestId: "inert-use",
    action: { type: "use", itemId: "rope", targetId: "chief" },
    model: quietModel,
  });

  expect(loadRun(db, runId).flags.unexpected).toBeUndefined();
  expect(result.narrative).not.toContain("不应出现");
});

test("multiple matching item outcomes fail closed and roll back every table", async () => {
  const matching = {
    targetId: "chief",
    conditions: [] as Array<Record<string, unknown>>,
    effects: [{ type: "set_flag", id: "ambiguous", value: true }],
    narrative: ["冲突"],
  };
  const { db, runId, story } = await itemOutcomeFixture([matching, matching]);
  const before = authoritativeSnapshot(db);

  await expect(
    runTurn({
      db,
      story,
      runId,
      requestId: "ambiguous-use",
      action: { type: "use", itemId: "rope", targetId: "chief" },
      model: quietModel,
    }),
  ).rejects.toThrow("AMBIGUOUS_ITEM_USE_OUTCOME");

  expect(authoritativeSnapshot(db)).toEqual(before);
});

async function randomFixture(seed: number): Promise<{
  db: Database;
  runId: string;
  story: StoryRepository;
}> {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.recoveryGoals = [];
    index.endings = [];
    index.events = [
      {
        id: "mist_bell",
        file: "story/events/mist_bell.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        actorIds: [],
        forced: false,
        blockedGoalTags: [],
        trigger: { type: "random", weight: 1 },
      },
      {
        id: "crow_shadow",
        file: "story/events/crow_shadow.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        actorIds: [],
        forced: false,
        blockedGoalTags: [],
        trigger: { type: "random", weight: 1 },
      },
      {
        id: "hall_only",
        file: "story/events/missing-hall-only.json",
        phaseId: "opening",
        locationId: "ancestral_hall",
        requiredFlags: [],
        actorIds: [],
        forced: false,
        blockedGoalTags: [],
        trigger: { type: "random", weight: 10 },
      },
    ];
  });
  for (const id of ["mist_bell", "crow_shadow"]) {
    writeFileSync(
      join(root, `story/events/${id}.json`),
      JSON.stringify({
        id,
        summary: id,
        actorIds: [],
        conditions: [],
        effects: [],
        narrative: [id],
      }),
    );
  }
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, crypto.randomUUID(), story, seed);
  return { db, runId: run.id, story };
}

async function drawRandomSequence(seed: number): Promise<{
  ids: string[];
  cursor: number;
  directorCalls: number;
}> {
  const { db, runId, story } = await randomFixture(seed);
  const ids: string[] = [];
  let directorCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      directorCalls += 1;
      throw new Error("random event reached Director");
    }
    return {
      characterId: (request.input as { character: { id: string } }).character.id,
    } as T;
  };
  for (const requestId of ["random-1", "random-2"]) {
    const result = await runTurn({
      db,
      story,
      runId,
      requestId,
      action: { type: "wait" },
      model,
    });
    for (const event of result.events) {
      if (event.type === "story.event" && event.source === "event") {
        ids.push(event.eventId);
      }
    }
  }
  return {
    ids,
    cursor: loadRunRandomState(db, runId).cursor,
    directorCalls,
  };
}

test("persisted uint32 seed and cursor replay weighted random events without Director", async () => {
  const first = await drawRandomSequence(0);
  const replay = await drawRandomSequence(0);
  const different = await drawRandomSequence(0x8000_0000);

  expect(first).toEqual(replay);
  expect(first.ids).toHaveLength(2);
  expect(first.cursor).toBe(2);
  expect(first.directorCalls).toBe(0);
  expect(different.ids[0]).not.toBe(first.ids[0]);
});

test("failed and idempotent turns do not consume another random draw", async () => {
  const { db, runId, story } = await randomFixture(7);
  const before = authoritativeSnapshot(db);

  await expect(
    runTurn({
      db,
      story,
      runId,
      requestId: "random-retry",
      action: { type: "wait" },
      model: async <T>() => ({ invented: true }) as T,
    }),
  ).rejects.toThrow("NPC_DECISION_INVALID");
  expect(authoritativeSnapshot(db)).toEqual(before);
  expect(loadRunRandomState(db, runId).cursor).toBe(0);

  const committed = await runTurn({
    db,
    story,
    runId,
    requestId: "random-retry",
    action: { type: "wait" },
    model: quietModel,
  });
  const retry = await runTurn({
    db,
    story,
    runId,
    requestId: "random-retry",
    action: { type: "wait" },
    model: async () => {
      throw new Error("idempotent retry called model");
    },
  });

  expect(retry).toEqual(committed);
  expect(loadRunRandomState(db, runId).cursor).toBe(1);
});

test("an older run derives random state read-only and inserts it only on a successful turn", async () => {
  const { db, runId, story } = await randomFixture(9);
  db.query("DELETE FROM run_random_state WHERE run_id = ?").run(runId);

  const fallback = loadRunRandomState(db, runId);
  expect(loadRunRandomState(db, runId)).toEqual(fallback);
  expect(
    db
      .query("SELECT 1 FROM run_random_state WHERE run_id = ?")
      .get(runId),
  ).toBeNull();

  await expect(
    runTurn({
      db,
      story,
      runId,
      requestId: "old-failed",
      action: { type: "wait" },
      model: async () => {
        throw new Error("offline");
      },
    }),
  ).rejects.toThrow("offline");
  expect(
    db
      .query("SELECT 1 FROM run_random_state WHERE run_id = ?")
      .get(runId),
  ).toBeNull();

  await runTurn({
    db,
    story,
    runId,
    requestId: "old-success",
    action: { type: "wait" },
    model: quietModel,
  });
  expect(loadRunRandomState(db, runId)).toEqual({
    seed: fallback.seed,
    cursor: 1,
  });
});

test("development checkpoints cover world and random state without entering repository reads", async () => {
  const opening = JSON.parse(
    readFileSync("stories/fixture/checkpoints/opening.json", "utf8"),
  );
  const bound = JSON.parse(
    readFileSync("stories/fixture/checkpoints/culprit-bound.json", "utf8"),
  );
  expect(opening).toMatchObject({
    run: { turn: 0, currentLocationId: "village_gate" },
    engine: { stagnationCount: 0 },
    random: { seed: 1, cursor: 0 },
    characters: { chief: { locationId: "village_gate" } },
    items: { rope: { holder: { type: "location" } } },
    discoveries: { beats: [], events: [] },
  });
  expect(bound).toMatchObject({
    run: {
      turn: 3,
      currentLocationId: "ancestral_hall",
      flags: { culprit_bound: true },
    },
    engine: {
      recoveryCounts: { culprit_reaches_victim: 0 },
    },
    random: { seed: 1, cursor: 0 },
    characters: { chief: { locationId: "ancestral_hall" } },
    items: { rope: { holder: { type: "player", id: "player" } } },
    discoveries: { beats: ["opening"], events: [] },
  });

  const story = await StoryRepository.open("stories/fixture");
  expect(story.readTrace().some((path) => path.startsWith("checkpoints/"))).toBe(
    false,
  );
});

function storyEventIds(result: Awaited<ReturnType<typeof runTurn>>): string[] {
  const ids: string[] = [];
  for (const event of result.events) {
    if (event.type === "story.event" && event.source === "event") {
      ids.push(event.eventId);
    }
  }
  return ids;
}

async function fixtureRun(seed = 11) {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, crypto.randomUUID(), story, seed);
  const observedMemoryOwners: Array<{
    characterId: string;
    memoryCharacterIds: string[];
  }> = [];
  let directorCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      directorCalls += 1;
      const input = request.input as {
        trigger: string;
        eligibleEvents: Array<{ id: string; actorIds: string[] }>;
      };
      const selected = input.eligibleEvents[0];
      return {
        eventIds: selected ? [selected.id] : [],
        awakenCharacterIds: selected?.actorIds ?? [],
        reasonCode: input.trigger,
      } as T;
    }
    const input = request.input as {
      character: { id: string };
      memories: Array<{ characterId: string }>;
    };
    observedMemoryOwners.push({
      characterId: input.character.id,
      memoryCharacterIds: input.memories.map(({ characterId }) => characterId),
    });
    return { characterId: input.character.id } as T;
  };
  return {
    db,
    runId: run.id,
    story,
    model,
    observedMemoryOwners,
    getDirectorCalls: () => directorCalls,
  };
}

async function turn(
  game: Awaited<ReturnType<typeof fixtureRun>>,
  requestId: string,
  action: Parameters<typeof runTurn>[0]["action"],
) {
  return runTurn({
    db: game.db,
    story: game.story,
    runId: game.runId,
    requestId,
    action,
    model: game.model,
  });
}

test("six opening waits receive repeatable authored pressure and preserve the fixed solution", async () => {
  const game = await fixtureRun(23);
  const randomIds: string[] = [];
  for (let index = 1; index <= 6; index += 1) {
    const ids = storyEventIds(
      await turn(game, `opening-wait-${index}`, { type: "wait" }),
    );
    if (index <= 2) randomIds.push(...ids);
    else expect(ids).toEqual(["village_pressure"]);
  }
  expect(new Set(randomIds)).toEqual(new Set(["mist_bell", "crow_shadow"]));
  const delayed = loadRun(game.db, game.runId);
  expect(delayed).toMatchObject({
    turn: 6,
    currentLocationId: "village_gate",
  });
  expect(delayed.endingId).toBeUndefined();
  expect(game.getDirectorCalls()).toBe(0);

  await turn(game, "delayed-enter-hall", {
    type: "move",
    to: "ancestral_hall",
  });
  await turn(game, "delayed-take-rope", { type: "take", itemId: "rope" });
  await turn(game, "delayed-bind", {
    type: "use",
    itemId: "rope",
    targetId: "chief",
  });
  expect(
    storyEventIds(await turn(game, "delayed-power", { type: "wait" })),
  ).toEqual(["power_cut_escape"]);
  await turn(game, "delayed-counter-power", {
    type: "use",
    itemId: "rope",
    targetId: "chief",
  });
  expect(
    storyEventIds(await turn(game, "delayed-distraction", { type: "wait" })),
  ).toEqual(["accomplice_distraction"]);
  await turn(game, "delayed-counter-distraction", {
    type: "use",
    itemId: "rope",
    targetId: "chief",
  });
  expect(
    storyEventIds(await turn(game, "delayed-alternate", { type: "wait" })),
  ).toEqual(["culprit_remains_bound"]);
  await turn(game, "delayed-take-evidence", {
    type: "take",
    itemId: "evidence",
  });
  expect(loadRun(game.db, game.runId).endingId).toBe("truth");
});

test("fixture completes the bound counter alternate evidence path through public turns", async () => {
  const game = await fixtureRun();

  await turn(game, "enter-hall", {
    type: "move",
    to: "ancestral_hall",
  });
  expect(loadRun(game.db, game.runId)).toMatchObject({
    turn: 1,
    currentLocationId: "ancestral_hall",
    characterLocations: { chief: "ancestral_hall" },
  });

  await turn(game, "take-rope", { type: "take", itemId: "rope" });
  expect(loadRun(game.db, game.runId).itemHolders.rope).toEqual({
    type: "player",
    id: "player",
  });

  await turn(game, "bind", {
    type: "use",
    itemId: "rope",
    targetId: "chief",
  });
  expect(loadRun(game.db, game.runId).flags).toMatchObject({
    culprit_bound: true,
  });

  const power = await turn(game, "power", { type: "wait" });
  expect(storyEventIds(power)).toEqual(["power_cut_escape"]);
  expect(loadRun(game.db, game.runId).flags).toMatchObject({
    culprit_bound: true,
    power_pending: true,
  });

  const powerCounter = await turn(game, "counter-power", {
    type: "use",
    itemId: "rope",
    targetId: "chief",
  });
  expect(storyEventIds(powerCounter)).toEqual([]);
  expect(loadRun(game.db, game.runId).flags).toMatchObject({
    culprit_bound: true,
    power_pending: false,
    power_countered: true,
  });

  const distraction = await turn(game, "distraction", { type: "wait" });
  expect(storyEventIds(distraction)).toEqual(["accomplice_distraction"]);
  expect(loadRun(game.db, game.runId).flags).toMatchObject({
    culprit_bound: true,
    distraction_pending: true,
  });

  const distractionCounter = await turn(game, "counter-distraction", {
    type: "use",
    itemId: "rope",
    targetId: "chief",
  });
  expect(storyEventIds(distractionCounter)).toEqual([]);
  expect(loadRun(game.db, game.runId).flags).toMatchObject({
    culprit_bound: true,
    distraction_pending: false,
    distraction_countered: true,
  });

  const alternate = await turn(game, "alternate", { type: "wait" });
  expect(storyEventIds(alternate)).toEqual(["culprit_remains_bound"]);
  expect(loadRun(game.db, game.runId).flags.truth_route_active).toBe(true);

  await turn(game, "take-evidence", {
    type: "take",
    itemId: "evidence",
  });
  const completed = loadRun(game.db, game.runId);
  expect(completed.endingId).toBe("truth");
  expect(completed.itemHolders.evidence).toEqual({
    type: "player",
    id: "player",
  });
  expect(
    game.db
      .query<{ discovery_id: string }, [string]>(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'event' ORDER BY rowid",
      )
      .all(game.runId)
      .map(({ discovery_id }) => discovery_id),
  ).toEqual([
    "power_cut_escape",
    "accomplice_distraction",
    "culprit_remains_bound",
  ]);
  expect(
    game.db
      .query<{ recovery_counts_json: string }, [string]>(
        "SELECT recovery_counts_json FROM run_engine_state WHERE run_id = ?",
      )
      .get(game.runId),
  ).toEqual({
    recovery_counts_json: '{"culprit_reaches_victim":2}',
  });
  expect(loadRunRandomState(game.db, game.runId)).toEqual({
    seed: 11,
    cursor: 0,
  });
  expect(game.getDirectorCalls()).toBe(0);
  for (const observation of game.observedMemoryOwners) {
    expect(new Set(observation.memoryCharacterIds)).toEqual(
      new Set([observation.characterId]),
    );
  }
});

test("either uncountered escape still opens the fixed evidence route to truth", async () => {
  for (const escape of ["power", "distraction"] as const) {
    const game = await fixtureRun();
    await turn(game, "enter-hall", {
      type: "move",
      to: "ancestral_hall",
    });
    await turn(game, "take-rope", { type: "take", itemId: "rope" });
    await turn(game, "bind", {
      type: "use",
      itemId: "rope",
      targetId: "chief",
    });
    expect(storyEventIds(await turn(game, "power", { type: "wait" }))).toEqual([
      "power_cut_escape",
    ]);
    if (escape === "distraction") {
      await turn(game, "counter-power", {
        type: "use",
        itemId: "rope",
        targetId: "chief",
      });
      expect(
        storyEventIds(await turn(game, "distraction", { type: "wait" })),
      ).toEqual(["accomplice_distraction"]);
    }

    const escaped = await turn(game, `ignore-${escape}`, { type: "wait" });
    const run = loadRun(game.db, game.runId);
    expect(run.flags).toMatchObject({
      culprit_bound: false,
      culprit_escaped: true,
      truth_route_active: true,
    });
    expect(run.endingId).toBeUndefined();
    expect(run.characterLocations.chief).toBe("village_gate");
    expect(storyEventIds(escaped)).not.toContain("culprit_remains_bound");
    expect(
      game.db
        .query(
          "SELECT 1 FROM discoveries WHERE run_id = ? AND kind = 'event' AND discovery_id = 'culprit_remains_bound'",
        )
        .get(game.runId),
    ).toBeNull();

    await turn(game, `take-evidence-${escape}`, {
      type: "take",
      itemId: "evidence",
    });
    expect(loadRun(game.db, game.runId)).toMatchObject({
      endingId: "truth",
      itemHolders: { evidence: { type: "player", id: "player" } },
    });
    expect(game.getDirectorCalls()).toBe(0);
  }
});

const trustRequired = { type: "relationship", characterId: "lin_qiu", metric: "trust", min: 2 };

function trustPlayer(db: Database, runId: string) {
  createSqliteStore(db).upsertEntityLedger(runId, {
    characterId: "lin_qiu", entityId: "player", trust: 2, suspicion: 0,
    stance: "friendly", knownFacts: [], updatedTurn: 0,
  });
}

test("relationship-gated movement from an item survives authoritative perception replay", async () => {
  const { db, runId, story } = await itemOutcomeFixture([{
    targetId: "chief", conditions: [trustRequired],
    effects: [{ type: "move_character", characterId: "chief", locationId: "ancestral_hall" }],
    narrative: ["林秋带走了村长。"],
  }]);
  trustPlayer(db, runId);
  await runTurn({
    db, runId, story, requestId: "escort", model: quietModel,
    action: { type: "use", itemId: "rope", targetId: "chief" },
  });
  expect(loadRun(db, runId).characterLocations.chief).toBe("ancestral_hall");
  db.close();
});

test("scripted replies can move an actor under a keyword and relationship condition", async () => {
  const root = copiedFixture();
  editJson(root, "characters/index.json", (index) => {
    index.characters.find((c: { id: string }) => c.id === "chief").mode = "scripted";
  });
  editJson(root, "characters/chief.json", (chief) => {
    chief.mode = "scripted";
    chief.scripted = {
      greeting: "你好", fallbackReply: "再等等。",
      rules: [{
        id: "send", keywords: ["出发"], conditions: [trustRequired], reply: "去祠堂吧。",
        effects: [{ type: "move_character", characterId: "lin_qiu", locationId: "ancestral_hall" }],
      }],
    };
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "scripted-move", story);
  const speak = (text: string) => runTurn({
    db, story, runId: run.id, requestId: text, model: async () => { throw new Error("unexpected AI"); },
    action: { type: "talk", characterId: "chief", text },
  });
  await speak("出发");
  expect(loadRun(db, run.id).characterLocations.lin_qiu).toBe("village_gate");
  trustPlayer(db, run.id);
  await speak("现在出发");
  expect(loadRun(db, run.id).characterLocations.lin_qiu).toBe("ancestral_hall");
  db.close();
});

for (const kind of ["random", "forced"] as const) {
  test(`${kind} events evaluate saved trust during selection and application`, async () => {
    const root = copiedFixture();
    editJson(root, "story/index.json", (index) => {
      Object.assign(index, { beats: [], endings: [], recoveryGoals: [], events: [{
        id: "village_pressure", phaseId: "opening", file: "story/events/village_pressure.json",
        requiredFlags: [], forced: kind === "forced",
        ...(kind === "random" ? { trigger: { type: "random", weight: 1 } } : {}),
      }] });
    });
    editJson(root, "story/events/village_pressure.json", (event) => {
      event.conditions = [trustRequired];
    });
    const story = await StoryRepository.open(root);
    const db = openDatabase(":memory:");
    const run = await getOrCreateRun(db, kind, story);
    const inspect = (requestId: string) => runTurn({
      db, story, runId: run.id, requestId, model: quietModel,
      action: { type: "inspect", targetId: "village_gate" },
    });
    expect((await inspect("before")).events).toHaveLength(1);
    trustPlayer(db, run.id);
    expect((await inspect("after")).events.some((e) => e.type === "story.event")).toBe(true);
    db.close();
  });
}

test("a phone search never commits a discovery shared with a locked item page", async () => {
  const root = copiedFixture();
  editJson(root, "items.json", (items) => {
    items[0].capabilities = { archive: { pages: [{
      id: "missing_person", file: "phone/pages/locked.json", title: "密件", snippet: "密件",
      keywords: ["密件"], conditions: [trustRequired],
    }] } };
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "overlap", story);
  await expect(runTurn({
    db, story, runId: run.id, requestId: "overlap", model: quietModel,
    action: { type: "phone.search", query: "失踪" },
  })).rejects.toThrow("DUPLICATE_PAGE_ID");
  expect(loadRun(db, run.id).turn).toBe(0);
  expect(createSqliteStore(db).loadDiscoveries(run.id, "page").size).toBe(0);
  db.close();
});

test("phone archive, item archive and formal map agree on saved player trust", async () => {
  const root = copiedFixture();
  editJson(root, "world/index.json", (index) => { index.formalMapConditions = [trustRequired]; });
  editJson(root, "phone/index.json", (index) => { index.pages[0].conditions = [trustRequired]; });
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialItemHolders.push({ itemId: "notes", holder: { type: "player", id: "player" } });
  });
  editJson(root, "items.json", (items) => items.push({
    id: "notes", name: "笔记", description: "线索", actions: ["inspect"],
    initialHolder: { type: "player", id: "player" },
    capabilities: { archive: { pages: [{
      id: "trail", file: "phone/pages/trail.json", title: "线索", snippet: "线索",
      keywords: ["失踪"], conditions: [trustRequired],
    }] } },
  }));
  writeFileSync(join(root, "phone/pages/trail.json"), JSON.stringify({ id: "trail", title: "线索", body: "线索" }));
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const store = createSqliteStore(db);
  const run = await getOrCreateRun(db, "disclosures", story);
  for (const trusted of [false, true]) {
    if (trusted) trustPlayer(db, run.id);
    for (const action of [
      { type: "item.search", itemId: "notes", query: "失踪" },
      { type: "phone.search", query: "失踪" },
    ] as const) {
      await runTurn({ db, story, runId: run.id, requestId: action.type + trusted, model: quietModel, action });
    }
    const view = await toGameView({ store, story, run: loadRun(db, run.id), assetUrl: (path) => path });
    expect({
      pages: [...store.loadDiscoveries(run.id, "page")].sort(), map: !!view.confirmedMap.image,
    }).toEqual({ pages: trusted ? ["missing_person", "trail"] : [], map: trusted });
  }
  db.close();
});
