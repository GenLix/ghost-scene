import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TurnResult, WorldEvent } from "../../src/contracts";
import {
  stagePerceptions,
  type PerceptionWitness,
} from "../../src/core/perception";
import { conditionsMatch } from "../../src/core/rules";
import { StoryRepository } from "../../src/story/repository";
import { openDatabase } from "../../src/store/database";
import {
  beginRequest,
  commitTurn,
  getOrCreateRun,
  loadCommittedRequest,
  loadCommittedTurns,
  loadRun,
  loadRunRandomState,
  restartRun,
  type TurnCommitProjection,
} from "../../src/store/runs";

async function fixture() {
  return {
    story: await StoryRepository.open("stories/fixture"),
    db: openDatabase(":memory:"),
  };
}

function childRowCounts(db: Database, runId: string): Record<string, number> {
  return Object.fromEntries(
    [
      "run_engine_state",
      "run_random_state",
      "characters",
      "memories",
      "items",
      "turn_requests",
      "discoveries",
    ].map((table) => [
      table,
      Number(
        db
          .query<{ count: number }, [string]>(
            `SELECT count(*) AS count FROM ${table} WHERE run_id = ?`,
          )
          .get(runId)?.count ?? 0,
      ),
    ]),
  );
}

function tableSnapshot(db: Database): Record<string, unknown[]> {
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

function baseProjection(
  db: Database,
  run: Awaited<ReturnType<typeof getOrCreateRun>>,
): TurnCommitProjection {
  return {
    currentLocationId: run.currentLocationId,
    phaseId: run.phaseId,
    flags: {},
    stagnationCount: 0,
    recoveryCounts: {},
    randomState: loadRunRandomState(db, run.id),
    characters: Object.entries(run.characterLocations).map(
      ([characterId, locationId]) => ({
        characterId,
        locationId,
        values: {},
        initialized: false,
      }),
    ),
    items: Object.entries(run.itemHolders).map(([itemId, holder]) => ({
      itemId,
      holder,
      state: {},
    })),
    discoveries: [],
    memories: [],
  };
}

async function storyWithRejectedPoisonedLocation(): Promise<StoryRepository> {
  const root = mkdtempSync(join(tmpdir(), "ghost-store-poisoned-location-"));
  cpSync("stories/fixture", root, { recursive: true });
  const indexPath = join(root, "world/index.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  const village = index.locations.find(
    ({ id }: { id: string }) => id === "village_gate",
  );
  village.exits = [];
  writeFileSync(indexPath, JSON.stringify(index));
  const locationPath = join(root, "world/village_gate.json");
  const location = JSON.parse(readFileSync(locationPath, "utf8"));
  location.visibleCharacterIds = ["chief"];
  writeFileSync(locationPath, JSON.stringify(location));
  const story = await StoryRepository.open(root);
  await expect(story.loadLocation("village_gate")).rejects.toThrow(
    "LOCATION_INDEX_MISMATCH",
  );
  await story.loadLocation("ancestral_hall");
  return story;
}

test("reuses one active run and seeds compact character state without loading chunks", async () => {
  const { story, db } = await fixture();
  const traceBefore = story.readTrace();

  const first = await getOrCreateRun(db, "install-a", story);
  const second = await getOrCreateRun(db, "install-a", story);

  expect(second).toEqual(first);
  expect(first.characterLocations).toEqual({
    chief: "village_gate",
    lin_qiu: "village_gate",
  });
  expect(first.itemHolders).toEqual({
    evidence: { type: "location", id: "ancestral_hall" },
    rope: { type: "location", id: "ancestral_hall" },
  });
  expect(
    db
      .query(
        "SELECT character_id, location_id, initialized FROM characters WHERE run_id = ? ORDER BY character_id",
      )
      .all(first.id),
  ).toEqual([
    { character_id: "chief", location_id: "village_gate", initialized: 0 },
    { character_id: "lin_qiu", location_id: "village_gate", initialized: 0 },
  ]);
  expect(
    db
      .query(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'location' ORDER BY discovery_id",
      )
      .all(first.id),
  ).toEqual([
    { discovery_id: "ancestral_hall" },
    { discovery_id: "village_gate" },
  ]);
  expect(story.readTrace()).toEqual(traceBefore);
  expect(
    db.query("SELECT count(*) AS count FROM runs WHERE installation_id = ?").get("install-a"),
  ).toEqual({ count: 1 });
});

test("run random seeds are uint32, explicit only at creation, and restartable", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "seeded", story, 17);
  expect(loadRunRandomState(db, run.id)).toEqual({ seed: 17, cursor: 0 });
  expect((await getOrCreateRun(db, "seeded", story, 17)).id).toBe(run.id);
  await expect(
    getOrCreateRun(db, "seeded", story, 18),
  ).rejects.toThrow("RANDOM_SEED_MISMATCH");
  expect(loadRunRandomState(db, run.id)).toEqual({ seed: 17, cursor: 0 });

  for (const invalid of [-1, 0x1_0000_0000, 1.5]) {
    await expect(
      getOrCreateRun(db, `invalid-${invalid}`, story, invalid),
    ).rejects.toThrow("INVALID_RANDOM_SEED");
  }

  const replacement = await restartRun(
    db,
    "seeded",
    story,
    { mode: "current", expectedRunId: run.id },
    23,
  );
  expect(replacement.id).not.toBe(run.id);
  expect(loadRunRandomState(db, replacement.id)).toEqual({
    seed: 23,
    cursor: 0,
  });
});

test("current restart atomically replaces only the exact authoritative run", async () => {
  const { story, db } = await fixture();
  const original = await getOrCreateRun(db, "restart-current", story);
  const replacement = await restartRun(db, "restart-current", story, {
    mode: "current",
    expectedRunId: original.id,
  });

  await expect(
    restartRun(db, "restart-current", story, {
      mode: "current",
      expectedRunId: original.id,
    }),
  ).rejects.toThrow("RUN_MISMATCH");
  expect(loadRun(db, replacement.id).id).toBe(replacement.id);
  expect(
    db
      .query<{ id: string }, [string]>(
        "SELECT id FROM runs WHERE installation_id = ?",
      )
      .get("restart-current"),
  ).toEqual({ id: replacement.id });
});

test("concurrent stale restarts create one replacement and preserve it", async () => {
  const { story, db } = await fixture();
  const original = await getOrCreateRun(db, "restart-concurrent", story);
  const request = {
    mode: "current" as const,
    expectedRunId: original.id,
  };

  const results = await Promise.allSettled([
    restartRun(db, "restart-concurrent", story, request),
    restartRun(db, "restart-concurrent", story, request),
  ]);
  const replacement = results.find(
    (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof restartRun>>> =>
      result.status === "fulfilled",
  );
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
  expect(replacement).toBeDefined();
  expect(
    db
      .query<{ id: string }, [string]>(
        "SELECT id FROM runs WHERE installation_id = ?",
      )
      .get("restart-concurrent"),
  ).toEqual({ id: replacement!.value.id });
});

test("upgrade restart is accepted only for a persisted story mismatch", async () => {
  const { story, db } = await fixture();
  const matching = await getOrCreateRun(db, "restart-upgrade-matching", story);
  await expect(
    restartRun(db, "restart-upgrade-matching", story, { mode: "upgrade" }),
  ).rejects.toThrow("RUN_MISMATCH");
  expect(loadRun(db, matching.id).id).toBe(matching.id);

  const mismatched = await getOrCreateRun(db, "restart-upgrade-old", story);
  db.query("UPDATE runs SET story_version = ? WHERE id = ?").run(
    "old-version",
    mismatched.id,
  );
  await expect(
    restartRun(db, "restart-upgrade-old", story, {
      mode: "current",
      expectedRunId: mismatched.id,
    }),
  ).rejects.toThrow("STORY_MISMATCH");
  const replacement = await restartRun(db, "restart-upgrade-old", story, {
    mode: "upgrade",
  });
  expect(replacement.id).not.toBe(mismatched.id);
  expect(replacement.storyId).toBe(story.manifest.id);
  expect(replacement.storyVersion).toBe(story.manifest.version);
});

test("a projected turn cannot rewrite its persisted random seed", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "seed-conflict", story, 31);
  const projection = baseProjection(db, run);
  projection.randomState = { seed: 32, cursor: 1 };
  const before = tableSnapshot(db);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "seed-conflict",
      0,
      { turn: 1, narrative: [], events: [] },
      projection,
      story,
    ),
  ).toThrow("RANDOM_SEED_MISMATCH");
  expect(tableSnapshot(db)).toEqual(before);
});

test("projected commits cannot jump or rewind the random cursor without a random event", async () => {
  for (const testCase of [
    { installationId: "cursor-jump", storedCursor: 0, projectedCursor: 99 },
    { installationId: "cursor-rewind", storedCursor: 1, projectedCursor: 0 },
  ]) {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(
      db,
      testCase.installationId,
      story,
      41,
    );
    db.query("UPDATE run_random_state SET cursor = ? WHERE run_id = ?").run(
      testCase.storedCursor,
      run.id,
    );
    const projection = baseProjection(db, run);
    projection.randomState.cursor = testCase.projectedCursor;
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        testCase.installationId,
        0,
        { turn: 1, narrative: [], events: [] },
        projection,
        story,
      ),
    ).toThrow("RANDOM_CURSOR_MISMATCH");
    expect(tableSnapshot(db)).toEqual(before);
  }
});

test("projected commits reject more than one authored random event atomically", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "multiple-random-events", story, 42);
  const projection = baseProjection(db, run);
  projection.randomState.cursor = 2;
  const events = await Promise.all(
    ["mist_bell", "crow_shadow"].map(async (eventId) => {
      const definition = await story.loadEvent(eventId);
      return {
        id: `${run.id}:1:story:${eventId}`,
        type: "story.event" as const,
        source: "event" as const,
        eventId,
        actorIds: definition.actorIds,
        locationId: "village_gate",
        summary: definition.summary,
        narrative: definition.narrative,
      };
    }),
  );
  const before = tableSnapshot(db);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "multiple-random-events",
      0,
      { turn: 1, narrative: [], events },
      projection,
      story,
    ),
  ).toThrow("MULTIPLE_RANDOM_EVENTS");
  expect(tableSnapshot(db)).toEqual(before);
});

test("projected commits reject random cursor overflow atomically", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "random-cursor-overflow", story, 43);
  db.query("UPDATE run_random_state SET cursor = ? WHERE run_id = ?").run(
    0xffff_ffff,
    run.id,
  );
  const projection = baseProjection(db, run);
  const definition = await story.loadEvent("mist_bell");
  const before = tableSnapshot(db);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "random-cursor-overflow",
      0,
      {
        turn: 1,
        narrative: [],
        events: [
          {
            id: `${run.id}:1:story:mist_bell`,
            type: "story.event",
            source: "event",
            eventId: "mist_bell",
            actorIds: definition.actorIds,
            locationId: "village_gate",
            summary: definition.summary,
            narrative: definition.narrative,
          },
        ],
      },
      projection,
      story,
    ),
  ).toThrow("RANDOM_CURSOR_EXHAUSTED");
  expect(tableSnapshot(db)).toEqual(before);
});

test("an old-run fallback seed is immutable and persists cursor zero after an eventless turn", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "old-run-zero-draw", story, 44);
  db.query("DELETE FROM run_random_state WHERE run_id = ?").run(run.id);
  const fallback = loadRunRandomState(db, run.id);
  const invalidProjection = baseProjection(db, run);
  invalidProjection.randomState.seed = (fallback.seed + 1) >>> 0;
  const before = tableSnapshot(db);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "old-run-wrong-seed",
      0,
      { turn: 1, narrative: [], events: [] },
      invalidProjection,
      story,
    ),
  ).toThrow("RANDOM_SEED_MISMATCH");
  expect(tableSnapshot(db)).toEqual(before);

  const projection = baseProjection(db, run);
  commitTurn(
    db,
    run.id,
    "old-run-zero-draw",
    0,
    { turn: 1, narrative: [], events: [] },
    projection,
    story,
  );
  expect(loadRunRandomState(db, run.id)).toEqual({
    seed: fallback.seed,
    cursor: 0,
  });
});

test("loaded SQL world state satisfies character-location and item-holder conditions", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);
  db.query("UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'chief'").run(
    run.id,
  );
  db.query(
    "INSERT INTO items (run_id, item_id, holder_type, holder_id) VALUES (?, 'key', 'player', 'player')",
  ).run(run.id);

  const loaded = loadRun(db, run.id);
  expect(loaded.characterLocations).toEqual({
    chief: "ancestral_hall",
    lin_qiu: "village_gate",
  });
  expect(loaded.itemHolders).toEqual({
    evidence: { type: "location", id: "ancestral_hall" },
    key: { type: "player", id: "player" },
    rope: { type: "location", id: "ancestral_hall" },
  });
  expect(
    conditionsMatch(loaded, [
      { type: "location", characterId: "chief", locationId: "ancestral_hall" },
      { type: "item_holder", itemId: "key", holderType: "player", holderId: "player" },
    ]),
  ).toBe(true);
});

test("refuses to reuse progress from a different story or story version", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);
  const root = mkdtempSync(join(tmpdir(), "ghost-store-story-"));
  cpSync("stories/fixture", root, { recursive: true });
  const manifestPath = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  manifest.version = "2";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await expect(
    getOrCreateRun(db, "install-a", await StoryRepository.open(root)),
  ).rejects.toThrow("STORY_MISMATCH");

  manifest.version = "1";
  manifest.id = "other-story";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await expect(
    getOrCreateRun(db, "install-a", await StoryRepository.open(root)),
  ).rejects.toThrow("STORY_MISMATCH");

  expect(loadRun(db, run.id)).toEqual(run);
});

test("restart atomically replaces the run and cascades all old world state", async () => {
  const { story, db } = await fixture();
  const old = await getOrCreateRun(db, "install-a", story);
  const memoryId = crypto.randomUUID();
  db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 100)",
  ).run(
    memoryId,
    old.id,
    "lin_qiu",
    "extra",
    "experienced",
    4,
    "village_gate",
    "temporary",
    10,
  );
  db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)").run(memoryId, "temporary");
  db.query(
    "INSERT INTO items (run_id, item_id, holder_type, holder_id, state_json) VALUES (?, 'temporary', 'player', 'player', '{}')",
  ).run(old.id);
  db.query(
    "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, 'old-request', ?)",
  ).run(old.id, JSON.stringify({ turn: 1, narrative: [], events: [] }));
  db.query(
    "INSERT OR IGNORE INTO discoveries (run_id, kind, discovery_id) VALUES (?, 'page', 'old-page')",
  ).run(old.id);

  const replacement = await restartRun(db, "install-a", story, {
    mode: "current",
    expectedRunId: old.id,
  });

  expect(replacement.id).not.toBe(old.id);
  expect(replacement.turn).toBe(0);
  expect(childRowCounts(db, old.id)).toEqual({
    run_engine_state: 0,
    run_random_state: 0,
    characters: 0,
    memories: 0,
    items: 0,
    turn_requests: 0,
    discoveries: 0,
  });
  expect(
    db
      .query<{ count: number }, [string]>(
        "SELECT count(*) AS count FROM memory_tags WHERE memory_id = ?",
      )
      .get(memoryId),
  ).toEqual({ count: 0 });
  expect(() => loadRun(db, old.id)).toThrow("RUN_NOT_FOUND");
  expect(loadRun(db, replacement.id)).toEqual(replacement);
});

test("request lookup is read-only and a committed request advances exactly once", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);
  const result: TurnResult = { turn: 1, narrative: ["雾更浓了。"], events: [] };

  expect(beginRequest(db, run.id, "req-1")).toBe("new");
  expect(
    db
      .query("SELECT count(*) AS count FROM turn_requests WHERE run_id = ? AND request_id = ?")
      .get(run.id, "req-1"),
  ).toEqual({ count: 0 });

  commitTurn(db, run.id, "req-1", 0, result);
  commitTurn(db, run.id, "req-1", 0, { turn: 1, narrative: ["different"], events: [] });

  expect(beginRequest(db, run.id, "req-1")).toBe("committed");
  expect(loadCommittedRequest(db, run.id, "req-1")).toEqual(result);
  expect(loadRun(db, run.id).turn).toBe(1);
});

test("committed turn history is complete, unique, in range, and ordered", async () => {
  const make = async (
    turn: number,
    results: Array<{ requestId: string; result: unknown }>,
  ) => {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, crypto.randomUUID(), story);
    db.query("UPDATE runs SET turn = ? WHERE id = ?").run(turn, run.id);
    const insert = db.query(
      "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, ?, ?)",
    );
    for (const { requestId, result } of results) {
      insert.run(run.id, requestId, JSON.stringify(result));
    }
    return { db, run };
  };
  const result = (turn: number): TurnResult => ({
    turn,
    narrative: [],
    events: [],
  });

  const ordered = await make(2, [
    { requestId: "second", result: result(2) },
    { requestId: "first", result: result(1) },
  ]);
  expect(loadCommittedTurns(ordered.db, ordered.run.id).map(({ turn }) => turn)).toEqual([1, 2]);

  for (const invalid of [
    await make(2, [{ requestId: "only", result: result(1) }]),
    await make(2, [
      { requestId: "left", result: result(1) },
      { requestId: "right", result: result(1) },
    ]),
    await make(2, [
      { requestId: "first", result: result(1) },
      { requestId: "outside", result: result(3) },
    ]),
    await make(1, [{ requestId: "corrupt", result: {} }]),
  ]) {
    expect(() => loadCommittedTurns(invalid.db, invalid.run.id)).toThrow(
      "INVALID_TURN_HISTORY",
    );
  }
});

test("a rejected phone-index alias cannot crash projected Store validation", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-store-phone-index-alias-"));
  cpSync("stories/fixture", root, { recursive: true });
  const manifestPath = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.capabilities.phone.index = "world/index.json";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const story = await StoryRepository.open(root);
  await expect(story.loadPhoneIndex()).rejects.toThrow(
    "STORY_RESOURCE_TYPE_MISMATCH",
  );
  expect(story.loadedPhoneIndex()).toBeUndefined();
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "phone-index-alias", story);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "phone-index-alias",
      0,
      { turn: 1, narrative: [], events: [] },
      baseProjection(db, run),
      story,
    ),
  ).not.toThrow();
  expect(loadRun(db, run.id).turn).toBe(1);
});

test("commit authority enforces ending requirements and permanently freezes an ended run", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "ending-authority", story);
  const result: TurnResult = { turn: 1, narrative: [], events: [] };
  const incomplete = {
    ...baseProjection(db, run),
    endingId: "truth",
    discoveries: [{ kind: "beat" as const, id: "opening" }],
  };
  const before = tableSnapshot(db);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "missing-required-beat",
      0,
      result,
      incomplete,
      story,
    ),
  ).toThrow("ENDING_REQUIREMENTS_NOT_MET");
  expect(tableSnapshot(db)).toEqual(before);

  const complete = {
    ...incomplete,
    discoveries: [
      { kind: "beat" as const, id: "opening" },
      { kind: "beat" as const, id: "truth_revealed" },
    ],
  };
  const committed = commitTurn(
    db,
    run.id,
    "reach-ending",
    0,
    result,
    complete,
    story,
  );
  expect(loadRun(db, run.id).endingId).toBe("truth");
  const ended = tableSnapshot(db);
  expect(
    commitTurn(
      db,
      run.id,
      "reach-ending",
      0,
      { turn: 1, narrative: ["ignored retry"], events: [] },
      complete,
      story,
    ),
  ).toEqual(committed);

  for (const [requestId, projection] of [
    ["advance-ended-run", undefined],
    ["clear-ending", { ...complete, endingId: undefined }],
    ["switch-ending", { ...complete, endingId: "invented" }],
  ] as const) {
    expect(() =>
      commitTurn(
        db,
        run.id,
        requestId,
        1,
        { turn: 2, narrative: [], events: [] },
        projection,
        projection ? story : undefined,
      ),
    ).toThrow("GAME_ALREADY_ENDED");
    expect(tableSnapshot(db)).toEqual(ended);
  }
});

test("turn conflicts roll back without writing a request", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);

  expect(() =>
    commitTurn(db, run.id, "stale", 1, { turn: 2, narrative: [], events: [] }),
  ).toThrow("TURN_CONFLICT");
  expect(loadRun(db, run.id).turn).toBe(0);
  expect(loadCommittedRequest(db, run.id, "stale")).toBeUndefined();
});

test("invalid event payloads never advance or persist a turn", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);

  expect(() =>
    commitTurn(db, run.id, "invalid", 0, {
      turn: 1,
      narrative: [],
      events: [null],
    } as unknown as TurnResult),
  ).toThrow("INVALID_TURN_RESULT");
  expect(loadRun(db, run.id).turn).toBe(0);
  expect(loadCommittedRequest(db, run.id, "invalid")).toBeUndefined();
});

test("phone event persistence rejects action-incompatible text fields", async () => {
  const invalidEvents = [
    {
      id: "event-1",
      type: "phone.used",
      actorId: "player",
      action: "message",
      target: "chief",
    },
    {
      id: "event-1",
      type: "phone.used",
      actorId: "player",
      action: "call",
      target: "chief",
      text: "not allowed",
    },
    {
      id: "event-1",
      type: "phone.used",
      actorId: "player",
      action: "search",
      target: "missing person",
      text: "not allowed",
    },
  ];

  for (const [index, event] of invalidEvents.entries()) {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, `install-${index}`, story);
    expect(() =>
      commitTurn(db, run.id, "invalid-phone", 0, {
        turn: 1,
        narrative: [],
        events: [event],
      } as unknown as TurnResult),
    ).toThrow("INVALID_TURN_RESULT");
    expect(loadRun(db, run.id).turn).toBe(0);
  }
});

test("legal phone message event round-trips with its opaque text", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);
  const result: TurnResult = {
    turn: 1,
    narrative: [],
    events: [
      {
        id: "event-1",
        type: "phone.used",
        actorId: "player",
        action: "message",
        target: "chief",
        text: "你在哪里",
      },
    ],
  };

  commitTurn(db, run.id, "message", 0, result);
  expect(loadCommittedRequest(db, run.id, "message")).toEqual(result);
});

test("malformed stored request JSON throws the stable validation error", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "install-a", story);
  db.run("PRAGMA ignore_check_constraints = ON");
  db.query(
    "INSERT INTO turn_requests (run_id, request_id, result_json) VALUES (?, 'corrupt', '{')",
  ).run(run.id);
  db.run("PRAGMA ignore_check_constraints = OFF");

  expect(() => loadCommittedRequest(db, run.id, "corrupt")).toThrow("INVALID_TURN_RESULT");
});

test("projected commits validate before writing and roll back unknown memory owners", async () => {
  const { story, db } = await fixture();
  const run = await getOrCreateRun(db, "projection", story);
  const result: TurnResult = { turn: 1, narrative: [], events: [] };
  const projection = baseProjection(db, run);

  expect(() =>
    commitTurn(
      db,
      run.id,
      "invalid-projection",
      0,
      result,
      { ...projection, stagnationCount: -1 },
      story,
    ),
  ).toThrow("INVALID_TURN_PROJECTION");
  expect(loadRun(db, run.id).turn).toBe(0);

  expect(() =>
    commitTurn(db, run.id, "unknown-owner", 0, result, {
      ...projection,
      memories: [
        {
          id: "unknown-memory",
          characterId: "unknown",
          eventId: "event",
          kind: "witnessed",
          turn: 1,
          locationId: run.currentLocationId,
          summary: "must roll back",
          importance: 50,
          credibility: 90,
          tags: [],
        },
      ],
    }, story),
  ).toThrow("CHARACTER_NOT_FOUND");
  expect(loadRun(db, run.id).turn).toBe(0);
  expect(
    db
      .query("SELECT count(*) AS count FROM turn_requests WHERE run_id = ?")
      .get(run.id),
  ).toEqual({ count: 0 });
  expect(
    db
      .query("SELECT count(*) AS count FROM memories WHERE run_id = ?")
      .get(run.id),
  ).toEqual({ count: 0 });

  const invalidAuthorities: Array<{
    requestId: string;
    projection: TurnCommitProjection;
    error: string;
  }> = [
    {
      requestId: "bad-location",
      projection: { ...projection, currentLocationId: "not-a-location" },
      error: "UNKNOWN_LOCATION",
    },
    {
      requestId: "bad-phase",
      projection: { ...projection, phaseId: "not-a-phase" },
      error: "UNKNOWN_PHASE",
    },
    {
      requestId: "bad-ending",
      projection: { ...projection, endingId: "not-an-ending" },
      error: "UNKNOWN_ENDING",
    },
    {
      requestId: "bad-event",
      projection: {
        ...projection,
        discoveries: [{ kind: "event", id: "not-an-event" }],
      },
      error: "UNKNOWN_DISCOVERY",
    },
  ];
  for (const invalid of invalidAuthorities) {
    expect(() =>
      commitTurn(
        db,
        run.id,
        invalid.requestId,
        0,
        result,
        invalid.projection,
        story,
      ),
    ).toThrow(invalid.error);
    expect(loadRun(db, run.id).turn).toBe(0);
  }
});

test("projected commits reject tampered authored story-event fields before every write", async () => {
  const cases = [
    {
      requestId: "tampered-actor",
      mutate: (event: Extract<TurnResult["events"][number], { type: "story.event" }>) => {
        event.actorIds = [];
      },
    },
    {
      requestId: "tampered-location",
      mutate: (event: Extract<TurnResult["events"][number], { type: "story.event" }>) => {
        event.locationId = "village_gate";
      },
    },
    {
      requestId: "injected-image",
      mutate: (event: Extract<TurnResult["events"][number], { type: "story.event" }>) => {
        Object.assign(event, { image: "assets/truth-revealed.svg" });
      },
    },
  ];

  for (const testCase of cases) {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, testCase.requestId, story);
    const beat = await story.loadBeat("opening");
    const event: Extract<TurnResult["events"][number], { type: "story.event" }> = {
      id: `${run.id}:1:beat:opening`,
      type: "story.event",
      source: "beat",
      eventId: "opening",
      actorIds: ["chief"],
      locationId: "ancestral_hall",
      summary: beat.narrative[0]!,
      narrative: beat.narrative,
    };
    testCase.mutate(event);
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        testCase.requestId,
        0,
        { turn: 1, narrative: [], events: [event] },
        baseProjection(db, run),
        story,
      ),
    ).toThrow("INVALID_STORY_EVENT");
    expect(tableSnapshot(db)).toEqual(before);
  }
});

test("projected commits require the complete canonical perception set atomically", async () => {
  const cases: Array<{
    requestId: string;
    mutate: (
      memories: TurnCommitProjection["memories"],
      beatEventId: string,
    ) => TurnCommitProjection["memories"];
  }> = [
    {
      requestId: "missing-perceptions",
      mutate: () => [],
    },
    {
      requestId: "extra-perception",
      mutate: (memories, beatEventId) => [
        ...memories,
        {
          id: `${beatEventId}:memory:lin_qiu`,
          characterId: "lin_qiu",
          eventId: beatEventId,
          kind: "witnessed",
          turn: 1,
          locationId: "village_gate",
          summary:
            "story.event: 你推开祠堂木门，村长紧跟进来，长明灯将两人的影子拉得很长。: 你推开祠堂木门，村长紧跟进来，长明灯将两人的影子拉得很长。",
          importance: 90,
          credibility: 90,
          tags: [
            "story.event",
            "opening",
            "beat",
            "ancestral_hall",
            "chief",
          ],
        },
      ],
    },
    ...[
      {
        requestId: "tampered-perception-kind",
        mutate: (memory: TurnCommitProjection["memories"][number]) => ({
          ...memory,
          kind: "witnessed" as const,
          credibility: 90,
        }),
      },
      {
        requestId: "tampered-perception-location",
        mutate: (memory: TurnCommitProjection["memories"][number]) => ({
          ...memory,
          locationId: "village_gate",
        }),
      },
      {
        requestId: "tampered-perception-summary",
        mutate: (memory: TurnCommitProjection["memories"][number]) => ({
          ...memory,
          summary: `${memory.summary} 篡改`,
        }),
      },
      {
        requestId: "tampered-perception-tags",
        mutate: (memory: TurnCommitProjection["memories"][number]) => ({
          ...memory,
          tags: [...memory.tags, "forged"],
        }),
      },
      {
        requestId: "tampered-perception-importance",
        mutate: (memory: TurnCommitProjection["memories"][number]) => ({
          ...memory,
          importance: 89,
        }),
      },
      {
        requestId: "tampered-perception-credibility",
        mutate: (memory: TurnCommitProjection["memories"][number]) => ({
          ...memory,
          credibility: 99,
        }),
      },
    ].map(({ requestId, mutate }) => ({
      requestId,
      mutate: (
        memories: TurnCommitProjection["memories"],
        beatEventId: string,
      ) =>
        memories.map((memory) =>
          memory.eventId === beatEventId ? mutate(memory) : memory,
        ),
    })),
  ];

  for (const testCase of cases) {
    const root = mkdtempSync(join(tmpdir(), `ghost-store-${testCase.requestId}-`));
    cpSync("stories/fixture", root, { recursive: true });
    const villagePath = join(root, "world/village_gate.json");
    const village = JSON.parse(readFileSync(villagePath, "utf8"));
    village.visibleCharacterIds = ["chief"];
    writeFileSync(villagePath, JSON.stringify(village));
    const story = await StoryRepository.open(root);
    const db = openDatabase(":memory:");
    const run = await getOrCreateRun(db, testCase.requestId, story);
    const beat = await story.loadBeat("opening");
    await story.loadLocation("village_gate");
    await story.loadLocation("ancestral_hall");
    const rootEventId = `${run.id}:1:root`;
    const beatEventId = `${run.id}:1:beat:opening`;
    const events: TurnResult["events"] = [
      {
        id: rootEventId,
        type: "player.moved",
        actorId: "player",
        from: "village_gate",
        to: "ancestral_hall",
      },
      {
        id: beatEventId,
        type: "story.event",
        source: "beat",
        eventId: "opening",
        actorIds: ["chief"],
        locationId: "ancestral_hall",
        summary: beat.narrative[0]!,
        narrative: beat.narrative,
      },
    ];
    const projection = baseProjection(db, run);
    projection.currentLocationId = "ancestral_hall";
    projection.flags = { hall_entered: true };
    projection.characters = projection.characters.map((character) =>
      character.characterId === "chief"
        ? { ...character, locationId: "ancestral_hall" }
        : character,
    );
    projection.discoveries = [{ kind: "beat", id: "opening" }];
    const canonicalMemories: TurnCommitProjection["memories"] = [
      {
        id: `${rootEventId}:memory:chief`,
        characterId: "chief",
        eventId: rootEventId,
        kind: "witnessed",
        turn: 1,
        locationId: "village_gate",
        summary: "player.moved: player moved from village_gate to ancestral_hall",
        importance: 60,
        credibility: 90,
        tags: ["player.moved", "player", "village_gate", "ancestral_hall"],
      },
      {
        id: `${beatEventId}:memory:chief`,
        characterId: "chief",
        eventId: beatEventId,
        kind: "experienced",
        turn: 1,
        locationId: "ancestral_hall",
        summary: `story.event: ${beat.narrative[0]!}: ${beat.narrative.join(" ")}`,
        importance: 90,
        credibility: 100,
        tags: ["story.event", "opening", "beat", "ancestral_hall", "chief"],
      },
    ];
    projection.memories = testCase.mutate(
      structuredClone(canonicalMemories),
      beatEventId,
    );
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        testCase.requestId,
        0,
        { turn: 1, narrative: beat.narrative, events },
        projection,
        story,
      ),
    ).toThrow("INVALID_PERCEPTION_MEMORY");
    expect(tableSnapshot(db)).toEqual(before);
  }
});

const invalidEventOriginCases: Array<{
  name: string;
  disconnectVillageGate?: true;
  event: (runId: string) => WorldEvent;
  witnesses: PerceptionWitness[];
  project: (projection: TurnCommitProjection) => void;
}> = [
  {
    name: "a forged player movement origin",
    event: (runId) => ({
      id: `${runId}:1:root`,
      type: "player.moved",
      actorId: "player",
      from: "ancestral_hall",
      to: "village_gate",
    }),
    witnesses: [
      { characterId: "chief", locationId: "village_gate" },
      { characterId: "lin_qiu", locationId: "village_gate" },
    ],
    project: () => undefined,
  },
  {
    name: "a forged NPC movement origin",
    event: (runId) => ({
      id: `${runId}:1:npc:chief`,
      type: "character.moved",
      actorId: "chief",
      from: "ancestral_hall",
      to: "village_gate",
    }),
    witnesses: [
      { characterId: "lin_qiu", locationId: "village_gate" },
      { characterId: "chief", locationId: "village_gate" },
    ],
    project: () => undefined,
  },
  {
    name: "a forged player wait location",
    event: (runId) => ({
      id: `${runId}:1:root`,
      type: "player.waited",
      actorId: "player",
      locationId: "ancestral_hall",
    }),
    witnesses: [
      { characterId: "chief", locationId: "village_gate" },
      { characterId: "lin_qiu", locationId: "village_gate" },
    ],
    project: () => undefined,
  },
  {
    name: "a forged NPC wait location",
    event: (runId) => ({
      id: `${runId}:1:npc:chief`,
      type: "character.waited",
      actorId: "chief",
      locationId: "ancestral_hall",
    }),
    witnesses: [{ characterId: "chief", locationId: "ancestral_hall" }],
    project: () => undefined,
  },
  {
    name: "a non-exit player movement",
    disconnectVillageGate: true,
    event: (runId) => ({
      id: `${runId}:1:root`,
      type: "player.moved",
      actorId: "player",
      from: "village_gate",
      to: "ancestral_hall",
    }),
    witnesses: [
      { characterId: "chief", locationId: "village_gate" },
      { characterId: "lin_qiu", locationId: "village_gate" },
    ],
    project: (projection) => {
      projection.currentLocationId = "ancestral_hall";
    },
  },
  {
    name: "a non-exit NPC movement",
    disconnectVillageGate: true,
    event: (runId) => ({
      id: `${runId}:1:npc:chief`,
      type: "character.moved",
      actorId: "chief",
      from: "village_gate",
      to: "ancestral_hall",
    }),
    witnesses: [
      { characterId: "lin_qiu", locationId: "village_gate" },
      { characterId: "chief", locationId: "ancestral_hall" },
    ],
    project: (projection) => {
      projection.characters = projection.characters.map((character) =>
        character.characterId === "chief"
          ? { ...character, locationId: "ancestral_hall" }
          : character,
      );
    },
  },
];

for (const testCase of invalidEventOriginCases) {
  test(`projected commits reject ${testCase.name} with matching perceptions atomically`, async () => {
    const root = mkdtempSync(join(tmpdir(), "ghost-store-event-origin-"));
    cpSync("stories/fixture", root, { recursive: true });
    if (testCase.disconnectVillageGate) {
      const indexPath = join(root, "world/index.json");
      const index = JSON.parse(readFileSync(indexPath, "utf8"));
      const village = index.locations.find(
        ({ id }: { id: string }) => id === "village_gate",
      );
      village.exits = [];
      writeFileSync(indexPath, JSON.stringify(index));
      const locationPath = join(root, "world/village_gate.json");
      const location = JSON.parse(readFileSync(locationPath, "utf8"));
      location.exits = [];
      writeFileSync(locationPath, JSON.stringify(location));
    }
    const story = await StoryRepository.open(root);
    const db = openDatabase(":memory:");
    const run = await getOrCreateRun(db, testCase.name, story);
    await story.loadLocation("village_gate");
    await story.loadLocation("ancestral_hall");
    const event = testCase.event(run.id);
    const projection = baseProjection(db, run);
    testCase.project(projection);
    projection.memories = stagePerceptions(1, event, testCase.witnesses);
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        testCase.name,
        0,
        { turn: 1, narrative: [], events: [event] },
        projection,
        story,
      ),
    ).toThrow("INVALID_PERCEPTION_MEMORY");
    expect(tableSnapshot(db)).toEqual(before);
  });
}

for (const testCase of [
  {
    name: "rejected location exits",
    event: (runId: string): WorldEvent => ({
      id: `${runId}:1:root`,
      type: "player.moved",
      actorId: "player",
      from: "village_gate",
      to: "ancestral_hall",
    }),
    project: (projection: TurnCommitProjection) => {
      projection.currentLocationId = "ancestral_hall";
    },
  },
  {
    name: "rejected location visibility",
    event: (runId: string): WorldEvent => ({
      id: `${runId}:1:root`,
      type: "player.waited",
      actorId: "player",
      locationId: "village_gate",
    }),
    project: (_projection: TurnCommitProjection) => undefined,
  },
]) {
  test(`projected commits cannot trust ${testCase.name} with matching perceptions`, async () => {
    const story = await storyWithRejectedPoisonedLocation();
    const db = openDatabase(":memory:");
    const run = await getOrCreateRun(db, testCase.name, story);
    const event = testCase.event(run.id);
    const projection = baseProjection(db, run);
    testCase.project(projection);
    projection.memories = stagePerceptions(1, event, [
      { characterId: "chief", locationId: "village_gate" },
    ]);
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        testCase.name,
        0,
        { turn: 1, narrative: [], events: [event] },
        projection,
        story,
      ),
    ).toThrow("INVALID_PERCEPTION_MEMORY");
    expect(tableSnapshot(db)).toEqual(before);
  });
}

test("projected commits require the exact authored beat image before every write", async () => {
  for (const [requestId, image] of [
    ["missing-beat-image", undefined],
    ["replaced-beat-image", "assets/village-gate.svg"],
  ] as const) {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, requestId, story);
    const beat = await story.loadBeat("truth_revealed");
    const storyEvent = {
      id: `${run.id}:1:beat:truth_revealed`,
      type: "story.event",
      source: "beat",
      eventId: "truth_revealed",
      actorIds: [],
      locationId: "ancestral_hall",
      summary: beat.narrative[0]!,
      narrative: beat.narrative,
      ...(image === undefined ? {} : { image }),
    } as unknown as Extract<
      TurnResult["events"][number],
      { type: "story.event" }
    >;
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        requestId,
        0,
        { turn: 1, narrative: [], events: [storyEvent] },
        baseProjection(db, run),
        story,
      ),
    ).toThrow("INVALID_STORY_EVENT");
    expect(tableSnapshot(db)).toEqual(before);
  }
});

test("projected commits require the exact authored event image before every write", async () => {
  for (const [requestId, image] of [
    ["missing-event-image", undefined],
    ["replaced-event-image", "assets/village-gate.svg"],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), `ghost-store-${requestId}-`));
    cpSync("stories/fixture", root, { recursive: true });
    const eventPath = join(root, "story/events/mist_bell.json");
    const authoredJson = JSON.parse(readFileSync(eventPath, "utf8"));
    authoredJson.image = "assets/truth-revealed.svg";
    writeFileSync(eventPath, JSON.stringify(authoredJson));
    const story = await StoryRepository.open(root);
    const db = openDatabase(":memory:");
    const run = await getOrCreateRun(db, requestId, story);
    const authored = await story.loadEvent("mist_bell");
    const storyEvent = {
      id: `${run.id}:1:story:mist_bell`,
      type: "story.event",
      source: "event",
      eventId: "mist_bell",
      actorIds: [],
      locationId: "village_gate",
      summary: authored.summary,
      narrative: authored.narrative,
      ...(image === undefined ? {} : { image }),
    } as unknown as Extract<
      TurnResult["events"][number],
      { type: "story.event" }
    >;
    const projection = baseProjection(db, run);
    projection.randomState.cursor = 1;
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        requestId,
        0,
        { turn: 1, narrative: [], events: [storyEvent] },
        projection,
        story,
      ),
    ).toThrow("INVALID_STORY_EVENT");
    expect(tableSnapshot(db)).toEqual(before);
  }
});

test("projected commits compare database entity sets with the static story authority", async () => {
  const corruptions: Array<{
    requestId: string;
    corrupt: (db: Database, runId: string) => void;
    expectedError: string;
  }> = [
    {
      requestId: "rogue-character",
      corrupt: (db, runId) => {
        db.query(
          "INSERT INTO characters (run_id, character_id, location_id) VALUES (?, 'rogue', 'village_gate')",
        ).run(runId);
      },
      expectedError: "STORY_CHARACTER_SET_MISMATCH",
    },
    {
      requestId: "missing-character",
      corrupt: (db, runId) => {
        db.query(
          "DELETE FROM characters WHERE run_id = ? AND character_id = 'chief'",
        ).run(runId);
      },
      expectedError: "STORY_CHARACTER_SET_MISMATCH",
    },
    {
      requestId: "rogue-item",
      corrupt: (db, runId) => {
        db.query(
          "INSERT INTO items (run_id, item_id, holder_type, holder_id) VALUES (?, 'rogue', 'location', 'village_gate')",
        ).run(runId);
      },
      expectedError: "STORY_ITEM_SET_MISMATCH",
    },
  ];

  for (const corruption of corruptions) {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, corruption.requestId, story);
    corruption.corrupt(db, run.id);
    const corrupted = loadRun(db, run.id);
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        corruption.requestId,
        0,
        { turn: 1, narrative: [], events: [] },
        baseProjection(db, corrupted),
        story,
      ),
    ).toThrow(corruption.expectedError);
    expect(tableSnapshot(db)).toEqual(before);
  }
});

test("projected commits reject orphan and unauthored initial memories atomically", async () => {
  {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, "orphan-memory", story);
    const projection = baseProjection(db, run);
    projection.memories = [
      {
        id: "orphan-memory",
        characterId: "lin_qiu",
        eventId: "not-in-result",
        kind: "witnessed",
        turn: 1,
        locationId: "village_gate",
        summary: "This event never happened.",
        importance: 50,
        credibility: 90,
        tags: ["orphan"],
      },
    ];
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        "orphan-memory",
        0,
        {
          turn: 1,
          narrative: [],
          events: [
            {
              id: `${run.id}:1:root`,
              type: "player.waited",
              actorId: "player",
              locationId: "village_gate",
            },
          ],
        },
        projection,
        story,
      ),
    ).toThrow("MEMORY_EVENT_NOT_FOUND");
    expect(tableSnapshot(db)).toEqual(before);
  }

  {
    const { story, db } = await fixture();
    const run = await getOrCreateRun(db, "fake-initial-memory", story);
    await story.loadCharacter("lin_qiu");
    const projection = baseProjection(db, run);
    projection.characters = projection.characters.map((character) =>
      character.characterId === "lin_qiu"
        ? { ...character, initialized: true }
        : character,
    );
    projection.memories = [
      {
        id: `initial:${run.id}:lin_qiu:99`,
        characterId: "lin_qiu",
        eventId: "initial:lin_qiu:99",
        kind: "experienced",
        turn: 0,
        locationId: "village_gate",
        summary: "Invented before the story began.",
        importance: 100,
        credibility: 100,
        tags: ["invented"],
      },
    ];
    const before = tableSnapshot(db);

    expect(() =>
      commitTurn(
        db,
        run.id,
        "fake-initial-memory",
        0,
        { turn: 1, narrative: [], events: [] },
        projection,
        story,
      ),
    ).toThrow("INVALID_INITIAL_MEMORY");
    expect(tableSnapshot(db)).toEqual(before);
  }
});
