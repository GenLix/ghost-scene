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
import {
  getOrCreateRun,
  loadCommittedRequest,
  loadRun,
  loadRunEngineState,
  restartRun,
} from "../../src/store/runs";
import { StoryRepository } from "../../src/story/repository";

async function fixture(installationId = crypto.randomUUID()) {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, installationId, story);
  return { story, db, run };
}

function runTurn(
  input: Omit<RunTurnInput, "expectedTurn"> & { expectedTurn?: number },
) {
  return executeRunTurn({
    ...input,
    expectedTurn:
      input.expectedTurn ?? loadRun(input.db, input.runId).turn,
  });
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

const quietModel: JsonModel = async <T>(request: ModelRequest<T>) =>
  ({
    characterId: String((request.input as { character?: { id?: string } }).character?.id),
  }) as T;

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-turn-story-"));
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

function configureSimpleRecovery(root: string): void {
  const recoveryIds = new Set([
    "power_cut_escape",
    "accomplice_distraction",
    "culprit_remains_bound",
  ]);
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    index.events = index.events
      .filter((event: any) => recoveryIds.has(event.id))
      .map((event: any) => {
        const simplified = {
          ...event,
          locationId: "village_gate",
          forced: false,
        };
        delete simplified.trigger;
        return simplified;
      });
  });
  for (const id of recoveryIds) {
    editJson(root, `story/events/${id}.json`, (event) => {
      event.conditions = [
        {
          type: "flag",
          id: "culprit_bound",
          equals: true,
        },
      ];
    });
  }
}

function configureMovementWitnesses(root: string): void {
  editJson(root, "characters/index.json", (index) => {
    index.characters.push(
      {
        id: "source_witness",
        file: "characters/source_witness.json",
        initialLocationId: "village_gate",
      },
      {
        id: "destination_witness",
        file: "characters/destination_witness.json",
        initialLocationId: "ancestral_hall",
      },
    );
  });
  for (const [id, name, initialLocationId] of [
    ["source_witness", "源地见证人", "village_gate"],
    ["destination_witness", "目的地见证人", "ancestral_hall"],
  ]) {
    writeFileSync(
      join(root, `characters/${id}.json`),
      JSON.stringify({
        id,
        name,
        profile: "只记录亲眼所见。",
        goals: ["记住所见事件"],
        abilities: [],
        relationships: [],
        initialLocationId,
        initialMemories: [],
      }),
    );
  }
  editJson(root, "world/village_gate.json", (location) => {
    location.visibleCharacterIds = ["chief", "source_witness"];
  });
  editJson(root, "world/ancestral_hall.json", (location) => {
    location.visibleCharacterIds = ["chief", "destination_witness"];
  });
}

test("invalid action and model failure leave every authoritative table unchanged", async () => {
  const { story, db, run } = await fixture();
  const before = tableSnapshot(db);

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "invalid",
      action: { type: "move", to: "burial_ground" },
      model: quietModel,
    }),
  ).rejects.toThrow("UNKNOWN_OR_UNREACHABLE_LOCATION");
  expect(tableSnapshot(db)).toEqual(before);

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "failure",
      action: { type: "wait" },
      model: async () => {
        throw new Error("model unavailable");
      },
    }),
  ).rejects.toThrow("model unavailable");
  expect(tableSnapshot(db)).toEqual(before);
});

test("same request is committed exactly once sequentially and concurrently", async () => {
  const { story, db, run } = await fixture();
  let calls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    calls += 1;
    await Promise.resolve();
    return {
      characterId: String((request.input as { character: { id: string } }).character.id),
    } as T;
  };
  const [left, right] = await Promise.all([
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "same",
      action: { type: "wait" },
      model,
    }),
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "same",
      action: { type: "wait" },
      model,
    }),
  ]);
  const third = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "same",
    action: { type: "wait" },
    model,
  });

  expect(right).toEqual(left);
  expect(third).toEqual(left);
  expect(loadRun(db, run.id).turn).toBe(1);
  expect(
    db
      .query<{ count: number }, [string]>(
        "SELECT count(*) AS count FROM turn_requests WHERE run_id = ?",
      )
      .get(run.id),
  ).toEqual({ count: 1 });
  expect(calls).toBe(2);
});

test("a stale unique expected turn is rejected before models, metrics, or state writes", async () => {
  const { story, db, run } = await fixture();
  const observed: unknown[] = [];
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return {
      characterId: String(
        (request.input as { character: { id: string } }).character.id,
      ),
    } as T;
  };
  const first = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "captured-at-zero-first",
    expectedTurn: 0,
    action: { type: "wait" },
    model,
    metricsSink: (metrics) => {
      observed.push(metrics);
    },
  });
  const callsAfterFirst = modelCalls;
  const stateAfterFirst = tableSnapshot(db);

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "captured-at-zero-second",
      expectedTurn: 0,
      action: { type: "wait" },
      model,
      metricsSink: (metrics) => {
        observed.push(metrics);
      },
    }),
  ).rejects.toThrow("TURN_CONFLICT");
  expect(loadRun(db, run.id).turn).toBe(1);
  expect(tableSnapshot(db)).toEqual(stateAfterFirst);
  expect(modelCalls).toBe(callsAfterFirst);
  expect(observed).toHaveLength(1);

  expect(
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId: "captured-at-zero-first",
      expectedTurn: 0,
      action: { type: "wait" },
      model,
      metricsSink: (metrics) => {
        observed.push(metrics);
      },
    }),
  ).toEqual(first);
  expect(modelCalls).toBe(callsAfterFirst);
  expect(observed).toHaveLength(1);
});

test("a reached ending freezes new turns while its committed request remains retryable", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [
      {
        id: "finish",
        file: "story/beats/finish.json",
        phaseId: "opening",
        requiredFlags: [],
      },
    ];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [
      { id: "truth", title: "真相", requiresBeatIds: ["finish"] },
    ];
  });
  writeFileSync(
    join(root, "story/beats/finish.json"),
    JSON.stringify({
      id: "finish",
      image: "assets/truth-revealed.svg",
      conditions: [],
      effects: [{ type: "reach_ending", endingId: "truth" }],
      narrative: ["真相已经揭开。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "ended-runtime", story);

  const ending = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "reach-ending",
    action: { type: "wait" },
    model: quietModel,
  });
  expect(
    ending.events.find(
      (event) => event.type === "story.event" && event.eventId === "finish",
    ),
  ).toMatchObject({ image: "assets/truth-revealed.svg" });
  expect(loadCommittedRequest(db, run.id, "reach-ending")).toEqual(ending);
  expect(loadRun(db, run.id).endingId).toBe("truth");
  expect(loadRunEngineState(db, run.id).stagnationCount).toBe(0);
  const before = tableSnapshot(db);
  expect(
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId: "reach-ending",
      action: { type: "wait" },
      model: async () => {
        throw new Error("idempotent ending retry called model");
      },
    }),
  ).toEqual(ending);
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "after-ending",
      action: { type: "wait" },
      model: async () => {
        throw new Error("ended run called model");
      },
    }),
  ).rejects.toThrow("GAME_ALREADY_ENDED");
  expect(tableSnapshot(db)).toEqual(before);
});

test("an authored effect cannot reach an ending before all required beats", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialItemHolders = [
      { itemId: "rope", holder: { type: "player", id: "player" } },
    ];
  });
  editJson(root, "items.json", (items) => {
    items.splice(0, items.length, {
      id: "rope",
      name: "麻绳",
      description: "一段麻绳。",
      initialHolder: { type: "player", id: "player" },
      actions: ["use"],
      useTargets: ["chief"],
      useOutcomes: [
        {
          targetId: "chief",
          conditions: [],
          effects: [{ type: "reach_ending", endingId: "truth" }],
          narrative: ["不应提前结束。"],
        },
      ],
    });
  });
  editJson(root, "story/index.json", (index) => {
    index.beats = [
      {
        id: "required",
        file: "story/beats/required.json",
        phaseId: "opening",
        requiredFlags: ["never"],
      },
    ];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [
      { id: "truth", title: "真相", requiresBeatIds: ["required"] },
    ];
  });
  writeFileSync(
    join(root, "story/beats/required.json"),
    JSON.stringify({
      id: "required",
      conditions: [],
      effects: [{ type: "reach_ending", endingId: "truth" }],
      narrative: ["真正的结局。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "ending-requirements", story);
  const before = tableSnapshot(db);

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "bypass-ending",
      action: { type: "use", itemId: "rope", targetId: "chief" },
      model: quietModel,
    }),
  ).rejects.toThrow("ENDING_REQUIREMENTS_NOT_MET");
  expect(tableSnapshot(db)).toEqual(before);
});

test("a rejected queued turn does not poison the run queue", async () => {
  const { story, db, run } = await fixture();
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "bad",
      action: { type: "wait" },
      model: async () => {
        throw new Error("temporary");
      },
    }),
  ).rejects.toThrow("temporary");

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "good",
      action: { type: "wait" },
      model: quietModel,
    }),
  ).resolves.toMatchObject({ turn: 1 });
});

test("different runs are not serialized", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const left = await getOrCreateRun(db, "left", story);
  const right = await getOrCreateRun(db, "right", story);
  let active = 0;
  let peak = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    active += 1;
    peak = Math.max(peak, active);
    await Bun.sleep(5);
    active -= 1;
    return {
      characterId: String((request.input as { character: { id: string } }).character.id),
    } as T;
  };

  await Promise.all([
    runTurn({
      db,
      story,
      runId: left.id,
      requestId: "left",
      action: { type: "wait" },
      model,
    }),
    runTurn({
      db,
      story,
      runId: right.id,
      requestId: "right",
      action: { type: "wait" },
      model,
    }),
  ]);
  expect(peak).toBeGreaterThan(1);
});

test("fixed phone search is local, normalized, bounded, and condition checked", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "phone-search", story);
  let modelCalls = 0;
  const model: JsonModel = async <T>() => {
    modelCalls += 1;
    return {} as T;
  };
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "search",
    action: { type: "phone.search", query: "  祠堂  " },
    model,
  });
  expect(
    db
      .query(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'page'",
      )
      .all(run.id),
  ).toEqual([{ discovery_id: "missing_person" }]);
  expect(modelCalls).toBe(0);

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "long",
      action: { type: "phone.search", query: "鬼".repeat(65) },
      model,
    }),
  ).rejects.toThrow("SEARCH_QUERY_TOO_LONG");
});

test("move triggers a destination beat once and records source and destination witnesses correctly", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [
      {
        id: "arrival",
        file: "story/beats/arrival.json",
        phaseId: "opening",
        locationId: "ancestral_hall",
        requiredFlags: [],
      },
    ];
    index.endings = [];
  });
  writeFileSync(
    join(root, "story/beats/arrival.json"),
    JSON.stringify({
      id: "arrival",
      conditions: [
        { type: "location", characterId: "player", locationId: "ancestral_hall" },
      ],
      effects: [{ type: "set_flag", id: "arrived", value: true }],
      narrative: ["你跨进祠堂。"],
    }),
  );
  editJson(root, "world/ancestral_hall.json", (location) => {
    location.visibleCharacterIds = ["lin_qiu"];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "move", story);
  db.query(
    "UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'lin_qiu'",
  ).run(run.id);

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move-there",
    action: { type: "move", to: "ancestral_hall" },
    model: quietModel,
  });
  expect(loadRun(db, run.id).flags.arrived).toBe(true);
  expect(
    db
      .query(
        "SELECT character_id, location_id FROM memories WHERE run_id = ? AND event_id LIKE '%:root' ORDER BY character_id",
      )
      .all(run.id),
  ).toEqual([
    { character_id: "chief", location_id: "village_gate" },
    { character_id: "lin_qiu", location_id: "ancestral_hall" },
  ]);

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move-back",
    action: { type: "move", to: "village_gate" },
    model: quietModel,
  });
  expect(
    db
      .query(
        "SELECT count(*) AS count FROM discoveries WHERE run_id = ? AND kind = 'beat' AND discovery_id = 'arrival'",
      )
      .get(run.id),
  ).toEqual({ count: 1 });
});

test("beat movement gives the actor and both sides private causal memories", async () => {
  const root = copiedFixture();
  configureMovementWitnesses(root);
  editJson(root, "story/index.json", (index) => {
    index.beats = [
      {
        id: "movement_beat",
        file: "story/beats/movement_beat.json",
        phaseId: "opening",
        locationId: "ancestral_hall",
        requiredFlags: [],
      },
    ];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  writeFileSync(
    join(root, "story/beats/movement_beat.json"),
    JSON.stringify({
      id: "movement_beat",
      conditions: [],
      effects: [
        {
          type: "move_character",
          characterId: "chief",
          locationId: "ancestral_hall",
        },
      ],
      narrative: ["村长从村口走进祠堂。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "beat-movement-witnesses", story);
  const awakened: string[] = [];

  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move",
    action: { type: "move", to: "ancestral_hall" },
    model: async <T>(request: ModelRequest<T>) => {
      const input = request.input as { character: { id: string } };
      awakened.push(input.character.id);
      return { characterId: input.character.id } as T;
    },
  });
  expect(
    result.events.find(
      (event) => event.type === "story.event" && event.eventId === "movement_beat",
    ),
  ).toMatchObject({ actorIds: ["chief"] });
  expect(
    db
      .query(
        "SELECT character_id, kind, location_id FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:beat:movement_beat`),
  ).toEqual([
    { character_id: "chief", kind: "experienced", location_id: "ancestral_hall" },
    { character_id: "destination_witness", kind: "witnessed", location_id: "ancestral_hall" },
    { character_id: "source_witness", kind: "witnessed", location_id: "village_gate" },
  ]);
  expect(awakened).toContain("chief");
});

test("authored event movement preserves source and destination witnesses", async () => {
  const root = copiedFixture();
  configureMovementWitnesses(root);
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [
      {
        id: "movement_event",
        file: "story/events/movement_event.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        actorIds: ["chief"],
        forced: true,
        blockedGoalTags: [],
      },
    ];
    index.recoveryGoals = [];
    index.endings = [];
  });
  writeFileSync(
    join(root, "story/events/movement_event.json"),
    JSON.stringify({
      id: "movement_event",
      summary: "村长从村口转移到祠堂。",
      actorIds: ["chief"],
      conditions: [],
      effects: [
        {
          type: "move_character",
          characterId: "chief",
          locationId: "ancestral_hall",
        },
      ],
      narrative: ["村长穿过雾气走进祠堂。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "event-movement-witnesses", story);

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "wait",
    action: { type: "wait" },
    model: quietModel,
  });

  expect(
    db
      .query(
        "SELECT character_id, kind, location_id FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:story:movement_event`),
  ).toEqual([
    { character_id: "chief", kind: "experienced", location_id: "ancestral_hall" },
    { character_id: "destination_witness", kind: "witnessed", location_id: "ancestral_hall" },
    { character_id: "source_witness", kind: "witnessed", location_id: "village_gate" },
  ]);
});

test("no-op beat and event movement still records and awakens location witnesses", async () => {
  const root = copiedFixture();
  configureMovementWitnesses(root);
  editJson(root, "story/index.json", (index) => {
    index.beats = [
      {
        id: "no_op_movement_beat",
        file: "story/beats/no_op_movement_beat.json",
        phaseId: "opening",
        locationId: "ancestral_hall",
        requiredFlags: [],
      },
    ];
    index.events = [
      {
        id: "no_op_movement_event",
        file: "story/events/no_op_movement_event.json",
        phaseId: "opening",
        locationId: "ancestral_hall",
        requiredFlags: [],
        actorIds: ["chief"],
        forced: true,
        blockedGoalTags: [],
      },
    ];
    index.recoveryGoals = [];
    index.endings = [];
  });
  writeFileSync(
    join(root, "story/beats/no_op_movement_beat.json"),
    JSON.stringify({
      id: "no_op_movement_beat",
      conditions: [],
      effects: [
        {
          type: "move_character",
          characterId: "chief",
          locationId: "village_gate",
        },
      ],
      narrative: ["村长仍守在村口。"],
    }),
  );
  writeFileSync(
    join(root, "story/events/no_op_movement_event.json"),
    JSON.stringify({
      id: "no_op_movement_event",
      summary: "村长没有离开村口。",
      actorIds: ["chief"],
      conditions: [],
      effects: [
        {
          type: "move_character",
          characterId: "chief",
          locationId: "village_gate",
        },
      ],
      narrative: ["雾散了一瞬，村长仍站在原处。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "no-op-movement-witnesses", story);
  db.query(
    "UPDATE runs SET current_location_id = 'ancestral_hall' WHERE id = ?",
  ).run(run.id);
  const awakened: string[] = [];

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "wait",
    action: { type: "wait" },
    model: async <T>(request: ModelRequest<T>) => {
      const input = request.input as { character: { id: string } };
      awakened.push(input.character.id);
      return { characterId: input.character.id } as T;
    },
  });

  for (const eventId of [
    `${run.id}:1:beat:no_op_movement_beat`,
    `${run.id}:1:story:no_op_movement_event`,
  ]) {
    expect(
      db
        .query(
          "SELECT character_id, kind, location_id FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
        )
        .all(run.id, eventId),
    ).toEqual([
      { character_id: "chief", kind: "experienced", location_id: "village_gate" },
      { character_id: "destination_witness", kind: "witnessed", location_id: "ancestral_hall" },
      { character_id: "source_witness", kind: "witnessed", location_id: "village_gate" },
    ]);
  }
  expect(awakened).toContain("source_witness");
});

test("remote phone NPC receives only its own state, memories, and actual location", async () => {
  const { story, db, run } = await fixture();
  db.query(
    "UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'lin_qiu'",
  ).run(run.id);
  const inputs: unknown[] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    inputs.push(request.input);
    const input = request.input as {
      character: { id: string };
    };
    return { characterId: input.character.id } as T;
  };
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "remote-call",
    action: { type: "phone.call", characterId: "lin_qiu" },
    model,
  });
  const linInput = inputs.find((candidate) =>
    JSON.stringify(candidate).includes('"id":"lin_qiu"'),
  );
  expect(linInput).toMatchObject({
    character: { id: "lin_qiu" },
    state: { characterId: "lin_qiu", locationId: "ancestral_hall" },
    location: { id: "ancestral_hall" },
  });
  expect(JSON.stringify(linInput)).not.toContain("chief_only");
  expect(JSON.stringify(linInput)).not.toContain('"id":"village_gate","name"');
});

test("a phone call never grants sight of the player's pockets, even on the same map tile", async () => {
  const { story, db, run } = await fixture();
  db.query("UPDATE items SET holder_type = 'player', holder_id = 'player' WHERE run_id = ?").run(run.id);
  const seen: Record<string, unknown>[] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    const input = request.input as { character: { id: string }; groundTruth: Record<string, unknown> };
    if (input.character.id === "lin_qiu") seen.push(input.groundTruth);
    return { characterId: input.character.id } as T;
  };
  await runTurn({
    db, story, model, runId: run.id, requestId: "call",
    action: { type: "phone.call", characterId: "lin_qiu" },
  });
  await runTurn({
    db, story, model, runId: run.id, requestId: "talk",
    action: { type: "talk", characterId: "lin_qiu", text: "这次当面说。" },
  });
  expect(seen[0]).toMatchObject({ interactionChannel: "remote", playerInSameLocation: false });
  expect(seen[0]).not.toHaveProperty("playerHeldItemIds");
  expect(seen[1]).toMatchObject({ interactionChannel: "local", playerInSameLocation: true });
  expect(seen[1]?.playerHeldItemIds).toContain("rope");
  db.close();
});

test("all NPC calls are private and parallel, and no model call runs in a transaction", async () => {
  const { story, db, run } = await fixture();
  let active = 0;
  let peak = 0;
  const inputs: string[] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    expect((db as Database & { inTransaction: boolean }).inTransaction).toBe(false);
    active += 1;
    peak = Math.max(peak, active);
    inputs.push(JSON.stringify(request.input));
    await Bun.sleep(5);
    active -= 1;
    const characterId = (request.input as { character: { id: string } }).character.id;
    return { characterId } as T;
  };
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "parallel",
    action: { type: "wait" },
    model,
  });
  expect(peak).toBe(2);
  expect(inputs).toHaveLength(2);
  expect(inputs.filter((input) => input.includes("chief_only"))).toHaveLength(1);
  expect(inputs.filter((input) => input.includes("失踪者最后在祠堂"))).toHaveLength(1);
});

test("malformed NPC proposal, commit failure, and turn conflict persist no engine effects", async () => {
  const first = await fixture();
  const beforeInvalid = tableSnapshot(first.db);
  await expect(
    runTurn({
      db: first.db,
      story: first.story,
      runId: first.run.id,
      requestId: "proposal",
      action: { type: "wait" },
      model: async <T>(request: ModelRequest<T>) =>
        ({
          characterId: (request.input as { character: { id: string } }).character.id,
          proposedAction: {
            type: "talk",
            characterId: "chief",
            text: "unsupported",
          },
        }) as T,
    }),
  ).rejects.toThrow("NPC_ACTION_NOT_ALLOWED");
  expect(tableSnapshot(first.db)).toEqual(beforeInvalid);

  const second = await fixture();
  second.db.exec(`
    CREATE TRIGGER reject_turn_request
    BEFORE INSERT ON turn_requests
    BEGIN SELECT RAISE(ABORT, 'forced commit failure'); END;
  `);
  const beforeCommit = tableSnapshot(second.db);
  await expect(
    runTurn({
      db: second.db,
      story: second.story,
      runId: second.run.id,
      requestId: "commit",
      action: { type: "wait" },
      model: quietModel,
    }),
  ).rejects.toThrow("forced commit failure");
  expect(tableSnapshot(second.db)).toEqual(beforeCommit);

  const third = await fixture();
  let changed = false;
  await expect(
    runTurn({
      db: third.db,
      story: third.story,
      runId: third.run.id,
      requestId: "conflict",
      action: { type: "wait" },
      model: async <T>(request: ModelRequest<T>) => {
        if (!changed) {
          changed = true;
          third.db.query("UPDATE runs SET turn = 1 WHERE id = ?").run(third.run.id);
        }
        return {
          characterId: (request.input as { character: { id: string } }).character.id,
        } as T;
      },
    }),
  ).rejects.toThrow("TURN_CONFLICT");
  expect(
    third.db
      .query("SELECT count(*) AS count FROM turn_requests WHERE run_id = ?")
      .get(third.run.id),
  ).toEqual({ count: 0 });
  expect(
    third.db
      .query("SELECT count(*) AS count FROM memories WHERE run_id = ?")
      .get(third.run.id),
  ).toEqual({ count: 0 });
});

test("blocked-goal recovery attempts advance across turns and use the alternate once", async () => {
  const root = copiedFixture();
  configureSimpleRecovery(root);
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "simple-recovery", story);
  db.query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?").run(
    run.id,
  );
  let directorCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      directorCalls += 1;
      return {
        eventIds: ["power_cut_escape"],
        awakenCharacterIds: ["chief"],
        reasonCode: "blocked_goal",
      } as T;
    }
    return {
      characterId: (request.input as { character: { id: string } }).character.id,
    } as T;
  };
  for (const requestId of ["recovery-1", "recovery-2", "alternate", "after"]) {
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId,
      action: { type: "wait" },
      model,
    });
  }
  expect(directorCalls).toBe(1);
  expect(loadRun(db, run.id).flags).toMatchObject({
    escape_attempted: true,
    distraction_attempted: true,
    truth_route_active: true,
  });
  expect(
    db
      .query(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'event' ORDER BY discovery_id",
      )
      .all(run.id),
  ).toEqual([
    { discovery_id: "accomplice_distraction" },
    { discovery_id: "culprit_remains_bound" },
    { discovery_id: "power_cut_escape" },
  ]);
  expect(
    db
      .query(
        "SELECT recovery_counts_json FROM run_engine_state WHERE run_id = ?",
      )
      .get(run.id),
  ).toEqual({ recovery_counts_json: '{"culprit_reaches_victim":2}' });
});

test("an authored blocked character cannot move until its flag clears", async () => {
  const root = copiedFixture();
  configureSimpleRecovery(root);
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "blocked-character", story);
  db.query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?").run(
    run.id,
  );
  const before = tableSnapshot(db);
  const movingChief: JsonModel = async <T>(request: ModelRequest<T>) =>
    (request.purpose === "director"
      ? {
          eventIds: ["power_cut_escape"],
          awakenCharacterIds: ["chief"],
          reasonCode: "blocked_goal",
        }
      : {
          characterId: (request.input as { character: { id: string } }).character.id,
          ...((request.input as { character: { id: string } }).character.id === "chief"
            ? { proposedAction: { type: "move", to: "ancestral_hall" } }
            : {}),
        }) as T;

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "blocked",
      action: { type: "wait" },
      model: movingChief,
    }),
  ).rejects.toThrow("NPC_ACTION_NOT_ALLOWED");
  expect(tableSnapshot(db)).toEqual(before);

  const recovery = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "blocked",
    action: { type: "wait" },
    model: async <T>(request: ModelRequest<T>) =>
      (request.purpose === "director"
        ? {
            eventIds: ["power_cut_escape"],
            awakenCharacterIds: ["chief"],
            reasonCode: "blocked_goal",
          }
        : {
            characterId: (request.input as { character: { id: string } }).character.id,
          }) as T,
  });
  expect(loadRun(db, run.id).characterLocations.chief).toBe("village_gate");
  expect(
    recovery.events.flatMap((event) =>
      event.type === "story.event" ? [event.eventId] : [],
    ),
  ).toContain("power_cut_escape");

  db.query("UPDATE runs SET flags_json = '{}' WHERE id = ?").run(run.id);
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "released",
    action: { type: "wait" },
    model: movingChief,
  });
  expect(loadRun(db, run.id).characterLocations.chief).toBe("ancestral_hall");
});

test("exact blocked-goal triggers release one recovery and then its alternate", async () => {
  const root = copiedFixture();
  configureSimpleRecovery(root);
  editJson(root, "story/events/power_cut_escape.json", (event) => {
    event.image = "assets/truth-revealed.svg";
  });
  editJson(root, "story/index.json", (index) => {
    const goal = index.recoveryGoals[0];
    goal.maxRecoveryAttempts = 1;
    const eventIds = new Set([
      ...goal.recoveryEventIds,
      goal.alternateEventId,
    ]);
    for (const event of index.events) {
      if (eventIds.has(event.id)) {
        event.trigger = { type: "blocked_goal", goalId: goal.goalId };
      }
    }
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "blocked-goal-trigger", story);
  db.query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?").run(
    run.id,
  );
  const model: JsonModel = async <T>(request: ModelRequest<T>) =>
    (request.purpose === "director"
      ? {
          eventIds: ["power_cut_escape"],
          awakenCharacterIds: ["chief"],
          reasonCode: "blocked_goal",
        }
      : {
          characterId: (request.input as { character: { id: string } }).character.id,
        }) as T;

  const recovery = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "recovery",
    action: { type: "wait" },
    model,
  });
  const alternate = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "alternate",
    action: { type: "wait" },
    model,
  });

  expect(
    recovery.events
      .filter((event) => event.type === "story.event")
      .map((event) => event.eventId),
  ).toContain("power_cut_escape");
  expect(
    recovery.events.find(
      (event) =>
        event.type === "story.event" &&
        event.eventId === "power_cut_escape",
    ),
  ).toMatchObject({ image: "assets/truth-revealed.svg" });
  expect(
    alternate.events
      .filter((event) => event.type === "story.event")
      .map((event) => event.eventId),
  ).toContain("culprit_remains_bound");
});

test("a resolved recovery goal releases the next goal and then generic Director flow", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    const firstGoal = index.recoveryGoals[0];
    const firstIds = new Set([
      ...firstGoal.recoveryEventIds,
      firstGoal.alternateEventId,
    ]);
    index.events = index.events
      .filter((event: any) => firstIds.has(event.id))
      .map((event: any) => ({
        ...event,
        locationId: "village_gate",
        requiredFlags: [firstGoal.blockedWhenFlag],
        forced: false,
        blockedGoalTags: [firstGoal.goalId],
        trigger: { type: "blocked_goal", goalId: firstGoal.goalId },
      }));
    index.events.push(
      {
        id: "second_recovery",
        file: "story/events/second_recovery.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: ["second_bound"],
        actorIds: ["chief"],
        forced: false,
        blockedGoalTags: ["second_goal"],
        trigger: { type: "blocked_goal", goalId: "second_goal" },
      },
      {
        id: "second_alternate",
        file: "story/events/second_alternate.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: ["second_bound"],
        actorIds: ["chief"],
        forced: false,
        blockedGoalTags: ["second_goal"],
        trigger: { type: "blocked_goal", goalId: "second_goal" },
      },
      {
        id: "second_recovery_b",
        file: "story/events/second_recovery_b.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: ["second_bound"],
        actorIds: ["chief"],
        forced: false,
        blockedGoalTags: ["second_goal"],
        trigger: { type: "blocked_goal", goalId: "second_goal" },
      },
      {
        id: "resume_pressure",
        file: "story/events/resume_pressure.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        actorIds: ["chief"],
        forced: false,
        blockedGoalTags: [],
        trigger: { type: "stagnation", afterTurns: 1 },
      },
      {
        id: "resume_pressure_b",
        file: "story/events/resume_pressure_b.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        actorIds: ["chief"],
        forced: false,
        blockedGoalTags: [],
        trigger: { type: "stagnation", afterTurns: 1 },
      },
    );
    index.recoveryGoals.push({
      goalId: "second_goal",
      blockedWhenFlag: "second_bound",
      blockedCharacterIds: ["chief"],
      recoveryEventIds: ["second_recovery", "second_recovery_b"],
      maxRecoveryAttempts: 1,
      alternateEventId: "second_alternate",
    });
    index.beats = [];
    index.endings = [];
  });
  for (const [id, effects] of [
    [
      "second_recovery",
      [{ type: "set_flag", id: "second_attempted", value: true }],
    ],
    [
      "second_alternate",
      [{ type: "set_flag", id: "second_route", value: true }],
    ],
    [
      "second_recovery_b",
      [{ type: "set_flag", id: "second_attempted_b", value: true }],
    ],
    [
      "resume_pressure",
      [{ type: "set_flag", id: "generic_resumed", value: true }],
    ],
    [
      "resume_pressure_b",
      [{ type: "set_flag", id: "generic_resumed_b", value: true }],
    ],
  ] as const) {
    writeFileSync(
      join(root, `story/events/${id}.json`),
      JSON.stringify({
        id,
        summary: id,
        actorIds: ["chief"],
        conditions:
          id.startsWith("resume_pressure")
            ? []
            : [{ type: "flag", id: "second_bound", equals: true }],
        effects,
        narrative: [id],
      }),
    );
  }
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "resolved-recovery", story);
  db.query(
    "UPDATE runs SET flags_json = '{\"culprit_bound\":true,\"second_bound\":true}' WHERE id = ?",
  ).run(run.id);
  for (const id of [
    "power_cut_escape",
    "accomplice_distraction",
    "culprit_remains_bound",
  ]) {
    db.query(
      "INSERT INTO discoveries (run_id, kind, discovery_id) VALUES (?, 'event', ?)",
    ).run(run.id, id);
  }
  const directorTriggers: string[] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      const input = request.input as {
        trigger: string;
        eligibleEvents: Array<{ id: string }>;
      };
      directorTriggers.push(input.trigger);
      const eventId = input.trigger === "blocked_goal"
        ? "second_recovery"
        : "resume_pressure";
      return {
        eventIds: [eventId],
        awakenCharacterIds: ["chief"],
        reasonCode: input.trigger,
      } as T;
    }
    const input = request.input as { character: { id: string } };
    return { characterId: input.character.id } as T;
  };

  const eventIds: string[] = [];
  for (const requestId of ["second-recovery", "second-alternate", "generic"]) {
    const result = await runTurn({
      db,
      story,
      runId: run.id,
      requestId,
      action: { type: "wait" },
      model,
    });
    eventIds.push(
      ...result.events
        .filter((event) => event.type === "story.event")
        .map((event) => event.eventId),
    );
  }

  expect(eventIds).toEqual([
    "second_recovery",
    "second_alternate",
    "resume_pressure",
  ]);
  expect(directorTriggers).toEqual(["blocked_goal", "stalled"]);
  expect(loadRun(db, run.id).flags).toMatchObject({
    second_route: true,
    generic_resumed: true,
  });
});

test("blocked-goal triggers require the active goal and never enter the generic forced path", async () => {
  const root = copiedFixture();
  configureSimpleRecovery(root);
  editJson(root, "story/index.json", (index) => {
    const activeGoalId = index.recoveryGoals[0].goalId;
    for (const event of index.events) {
      event.trigger = { type: "blocked_goal", goalId: "other_goal" };
    }
    index.events.push({
      id: "rogue_generic",
      file: "story/events/rogue_generic.json",
      phaseId: "opening",
      locationId: "village_gate",
      requiredFlags: [],
      actorIds: [],
      forced: true,
      blockedGoalTags: [],
      trigger: { type: "blocked_goal", goalId: activeGoalId },
    });
  });
  writeFileSync(
    join(root, "story/events/rogue_generic.json"),
    JSON.stringify({
      id: "rogue_generic",
      summary: "must stay outside the generic path",
      actorIds: [],
      conditions: [],
      effects: [],
      narrative: ["must not fire"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "blocked-goal-exactness", story);
  db.query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?").run(
    run.id,
  );

  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "turn",
    action: { type: "wait" },
    model: quietModel,
  });

  expect(
    result.events.filter((event) => event.type === "story.event"),
  ).toEqual([]);
});

test("invalid Director output rolls back projected beats, recovery, initialization, and memories", async () => {
  const root = copiedFixture();
  configureSimpleRecovery(root);
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "bad-director", story);
  db.query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?").run(
    run.id,
  );
  const before = tableSnapshot(db);
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "bad-director",
      action: { type: "wait" },
      model: async <T>(request: ModelRequest<T>) =>
        (request.purpose === "director"
          ? {
              eventIds: ["invented"],
              awakenCharacterIds: [],
              reasonCode: "blocked_goal",
            }
          : {
              characterId: (request.input as { character: { id: string } }).character.id,
            }) as T,
    }),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");
  expect(tableSnapshot(db)).toEqual(before);
});

test("new and restarted runs seed compact authored item holders without loading definitions", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialItemHolders = [
      {
        itemId: "key",
        holder: { type: "location", id: "village_gate" },
      },
    ];
  });
  editJson(root, "items.json", (items) => {
    items.push({
      id: "key",
      name: "钥匙",
      description: "旧钥匙",
      initialHolder: { type: "location", id: "village_gate" },
      actions: ["inspect", "take"],
    });
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "items", story);
  expect(run.itemHolders).toEqual({
    key: { type: "location", id: "village_gate" },
  });
  expect(
    (
      await restartRun(db, "items", story, {
        mode: "current",
        expectedRunId: run.id,
      })
    ).itemHolders,
  ).toEqual({
    key: { type: "location", id: "village_gate" },
  });
  expect(story.readTrace()).not.toContain("items.json");
});

test("inspect loads only accessible item definitions and dropped items remain takeable", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "item-investigation", story);

  const locationInspect = await story.captureReads(() =>
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "inspect-location",
      action: { type: "inspect", targetId: "village_gate" },
      model: quietModel,
    }),
  );
  expect(locationInspect.reads).not.toContain("items.json");

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move-hall",
    action: { type: "move", to: "ancestral_hall" },
    model: quietModel,
  });
  const itemInspect = await story.captureReads(() =>
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "inspect-evidence",
      action: { type: "inspect", targetId: "evidence" },
      model: quietModel,
    }),
  );
  expect(itemInspect.reads).toContain("items.json");
  expect(itemInspect.value.narrative).toContain(
    "供桌夹层里露出一本边角发黑的旧账册。",
  );

  for (const [requestId, action] of [
    ["take-hall", { type: "take", itemId: "evidence" }],
    ["move-gate", { type: "move", to: "village_gate" }],
    ["drop-gate", { type: "drop", itemId: "evidence" }],
    ["retake-gate", { type: "take", itemId: "evidence" }],
  ] as const) {
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId,
      action,
      model: quietModel,
    });
  }
  expect(loadRun(db, run.id).itemHolders.evidence).toEqual({
    type: "player",
    id: "player",
  });
});

test("disabled phone fails before phone content is loaded", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.capabilities.phone = { enabled: false };
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "no-phone", story);
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "search",
      action: { type: "phone.search", query: "祠堂" },
      model: quietModel,
    }),
  ).rejects.toThrow("PHONE_UNAVAILABLE");
  expect(story.readTrace().some((path) => path.startsWith("phone/"))).toBe(false);
});

test("phone search returns no locked or unmatched authored page and never calls a model", async () => {
  const root = copiedFixture();
  editJson(root, "phone/index.json", (index) => {
    index.pages[0].conditions = [
      { type: "flag", id: "archive_unlocked", equals: true },
    ];
  });
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "locked-search", story);
  let calls = 0;
  const model: JsonModel = async <T>() => {
    calls += 1;
    return {} as T;
  };
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "locked",
    action: { type: "phone.search", query: "祠堂" },
    model,
  });
  db.query(
    "UPDATE runs SET flags_json = '{\"archive_unlocked\":true}' WHERE id = ?",
  ).run(run.id);
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "unmatched",
    action: { type: "phone.search", query: "天气" },
    model,
  });
  expect(
    db
      .query(
        "SELECT count(*) AS count FROM discoveries WHERE run_id = ? AND kind = 'page'",
      )
      .get(run.id),
  ).toEqual({ count: 0 });
  expect(calls).toBe(0);
});

test("inspect, talk, and unmatched search accumulate real stagnation before pressure acts", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    index.recoveryGoals = [];
    index.events = [
      {
        id: "pressure",
        file: "story/events/pressure.json",
        phaseId: "opening",
        requiredFlags: [],
        actorIds: [],
        forced: true,
        blockedGoalTags: [],
        trigger: { type: "stagnation", afterTurns: 3 },
      },
    ];
  });
  writeFileSync(
    join(root, "story/events/pressure.json"),
    JSON.stringify({
      id: "pressure",
      summary: "停滞压力。",
      actorIds: [],
      conditions: [],
      effects: [{ type: "set_flag", id: "pressure_fired", value: true }],
      narrative: ["雾从四面压近。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "real-stagnation", story);
  const actions = [
    { type: "inspect" as const, targetId: "village_gate" },
    { type: "talk" as const, characterId: "chief", text: "……" },
    { type: "phone.search" as const, query: "天气" },
  ];

  for (const [index, action] of actions.entries()) {
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId: `stagnant-${index}`,
      action,
      model: quietModel,
    });
    expect(loadRunEngineState(db, run.id).stagnationCount).toBe(index + 1);
  }
  expect(loadRun(db, run.id).flags.pressure_fired).toBe(true);
  expect(loadRunEngineState(db, run.id).stagnationCount).toBe(3);
});

test("authoritative progress resets stagnation regardless of action type", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialConfirmedLocationIds = ["village_gate"];
  });
  editJson(root, "story/index.json", (index) => {
    index.phases.push({ id: "investigation" });
    index.beats = [
      {
        id: "progress",
        file: "story/beats/progress.json",
        phaseId: "opening",
        requiredFlags: [],
      },
    ];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  writeFileSync(
    join(root, "story/beats/progress.json"),
    JSON.stringify({
      id: "progress",
      conditions: [],
      effects: [
        { type: "set_flag", id: "clue_found", value: true },
        {
          type: "move_character",
          characterId: "chief",
          locationId: "ancestral_hall",
        },
        { type: "reveal_location", locationId: "ancestral_hall" },
        { type: "advance_phase", phaseId: "investigation" },
      ],
      narrative: ["新的线索推动了调查。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "progress-reset", story);
  db.query(
    "UPDATE run_engine_state SET stagnation_count = 4 WHERE run_id = ?",
  ).run(run.id);

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "progress-on-wait",
    action: { type: "wait" },
    model: quietModel,
  });
  expect(loadRunEngineState(db, run.id).stagnationCount).toBe(0);
  expect(loadRun(db, run.id)).toMatchObject({
    phaseId: "investigation",
    flags: { clue_found: true },
    characterLocations: { chief: "ancestral_hall" },
  });
  expect(
    db
      .query(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind IN ('beat', 'location') ORDER BY kind, discovery_id",
      )
      .all(run.id),
  ).toContainEqual({ discovery_id: "progress" });
});

test("movement, item-holder changes, and authored page discovery each reset stagnation", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "concrete-progress", story);
  const progressActions = [
    { type: "move" as const, to: "ancestral_hall" },
    { type: "take" as const, itemId: "rope" },
    { type: "phone.search" as const, query: "祠堂" },
  ];
  for (const [index, action] of progressActions.entries()) {
    db.query(
      "UPDATE run_engine_state SET stagnation_count = 4 WHERE run_id = ?",
    ).run(run.id);
    await runTurn({
      db,
      story,
      runId: run.id,
      requestId: `progress-${index}`,
      action,
      model: quietModel,
    });
    expect(loadRunEngineState(db, run.id).stagnationCount).toBe(0);
  }
});

test("configured stagnation and phase-entry events fire once without Director model choice", async () => {
  const stagnationRoot = copiedFixture();
  editJson(stagnationRoot, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    index.recoveryGoals = [];
    index.events = [
      {
        id: "bell",
        file: "story/events/bell.json",
        phaseId: "opening",
        requiredFlags: [],
        actorIds: [],
        forced: true,
        blockedGoalTags: [],
        trigger: { type: "stagnation", afterTurns: 2 },
      },
    ];
  });
  writeFileSync(
    join(stagnationRoot, "story/events/bell.json"),
    JSON.stringify({
      id: "bell",
      summary: "钟声逼迫玩家行动。",
      actorIds: [],
      conditions: [],
      effects: [{ type: "set_flag", id: "bell_rang", value: true }],
      narrative: ["远处钟声响起。"],
    }),
  );
  const stagnationStory = await StoryRepository.open(stagnationRoot);
  const stagnationDb = openDatabase(":memory:");
  const stagnationRun = await getOrCreateRun(
    stagnationDb,
    "stagnation",
    stagnationStory,
  );
  let directorCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") directorCalls += 1;
    return {
      characterId: (request.input as { character: { id: string } }).character.id,
    } as T;
  };
  for (const requestId of ["wait-1", "wait-2", "wait-3"]) {
    await runTurn({
      db: stagnationDb,
      story: stagnationStory,
      runId: stagnationRun.id,
      requestId,
      action: { type: "wait" },
      model,
    });
  }
  expect(loadRun(stagnationDb, stagnationRun.id).flags.bell_rang).toBe(true);
  expect(directorCalls).toBe(0);
  expect(
    stagnationDb
      .query(
        "SELECT count(*) AS count FROM discoveries WHERE run_id = ? AND kind = 'event' AND discovery_id = 'bell'",
      )
      .get(stagnationRun.id),
  ).toEqual({ count: 1 });

  const phaseRoot = copiedFixture();
  editJson(phaseRoot, "story/index.json", (index) => {
    index.phases.push({ id: "investigation" });
    index.beats = [
      {
        id: "enter_investigation",
        file: "story/beats/enter_investigation.json",
        phaseId: "opening",
        requiredFlags: [],
      },
    ];
    index.endings = [];
    index.recoveryGoals = [];
    index.events = [
      {
        id: "phase_pressure",
        file: "story/events/phase_pressure.json",
        phaseId: "investigation",
        requiredFlags: [],
        actorIds: [],
        forced: true,
        blockedGoalTags: [],
        trigger: { type: "phase_entry" },
      },
    ];
  });
  writeFileSync(
    join(phaseRoot, "story/beats/enter_investigation.json"),
    JSON.stringify({
      id: "enter_investigation",
      conditions: [],
      effects: [{ type: "advance_phase", phaseId: "investigation" }],
      narrative: [],
    }),
  );
  writeFileSync(
    join(phaseRoot, "story/events/phase_pressure.json"),
    JSON.stringify({
      id: "phase_pressure",
      summary: "调查阶段开始时施压。",
      actorIds: [],
      conditions: [],
      effects: [{ type: "set_flag", id: "pressure_started", value: true }],
      narrative: [],
    }),
  );
  const phaseStory = await StoryRepository.open(phaseRoot);
  const phaseDb = openDatabase(":memory:");
  const phaseRun = await getOrCreateRun(phaseDb, "phase", phaseStory);
  await runTurn({
    db: phaseDb,
    story: phaseStory,
    runId: phaseRun.id,
    requestId: "phase-entry",
    action: { type: "phone.search", query: "天气" },
    model: quietModel,
  });
  expect(loadRun(phaseDb, phaseRun.id)).toMatchObject({
    phaseId: "investigation",
    flags: { pressure_started: true },
  });
});

test("conflicting authored mutations fail closed before any model or write", async () => {
  const root = copiedFixture();
  editJson(root, "story/beats/opening.json", (beat) => {
    beat.effects = [
      { type: "set_flag", id: "truth", value: true },
      { type: "set_flag", id: "truth", value: false },
    ];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "conflict", story);
  const before = tableSnapshot(db);
  let calls = 0;
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "conflict",
      action: { type: "move", to: "ancestral_hall" },
      model: async <T>() => {
        calls += 1;
        return {} as T;
      },
    }),
  ).rejects.toThrow("CONFLICTING_STATE_MUTATIONS");
  expect(calls).toBe(0);
  expect(tableSnapshot(db)).toEqual(before);
});

test("NPC speech is public while belief remains private to its owner", async () => {
  const { story, db, run } = await fixture();
  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "speech",
    action: { type: "wait" },
    model: async <T>(request: ModelRequest<T>) => {
      const characterId = (request.input as { character: { id: string } }).character.id;
      return {
        characterId,
        speech: `${characterId} speaks`,
        ...(characterId === "chief"
          ? { belief: { summary: "Keep the secret.", tags: ["secret"] } }
          : {}),
      } as T;
    },
  });
  expect(
    result.events.filter(({ type }) => type === "character.spoke"),
  ).toHaveLength(2);
  expect(result.narrative).toContain("村长: chief speaks");
  expect(result.narrative).toContain("林秋: lin_qiu speaks");
  expect(result.narrative).not.toContain("chief: chief speaks");
  expect(result.narrative).not.toContain("lin_qiu: lin_qiu speaks");
  expect(
    db
      .query(
        "SELECT character_id, event_id, summary FROM memories WHERE run_id = ? AND id = ?",
      )
      .all(run.id, `${run.id}:1:belief:chief`),
  ).toEqual([
    {
      character_id: "chief",
      event_id: `${run.id}:1:speech:chief`,
      summary: "Keep the secret.",
    },
  ]);
});

test("local NPC speech becomes owner-scoped hearsay without copying the speaker secret", async () => {
  const { story, db, run } = await fixture();
  const heardByLin: Array<{
    memories: Array<{
      eventId: string;
      kind: string;
      sourceCharacterId?: string;
      summary: string;
      credibility: number;
      tags: string[];
    }>;
  }> = [];

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "chief-speaks",
    action: { type: "wait" },
    model: async <T>(request: ModelRequest<T>) => {
      const characterId = (request.input as { character: { id: string } }).character.id;
      return {
        characterId,
        ...(characterId === "chief"
          ? { speech: "村长只说祠堂不安全。" }
          : {}),
      } as T;
    },
  });

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "lin-remembers",
    action: { type: "talk", characterId: "lin_qiu", text: "村长刚才说了什么？" },
    model: async <T>(request: ModelRequest<T>) => {
      const input = request.input as {
        character: { id: string };
        memories: typeof heardByLin[number]["memories"];
      };
      if (input.character.id === "lin_qiu") {
        heardByLin.push({ memories: input.memories });
      }
      return { characterId: input.character.id } as T;
    },
  });

  const speechEventId = `${run.id}:1:speech:chief`;
  expect(
    db
      .query(
        "SELECT character_id, event_id, kind, source_character_id, credibility FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, speechEventId),
  ).toEqual([
    {
      character_id: "chief",
      event_id: speechEventId,
      kind: "experienced",
      source_character_id: null,
      credibility: 100,
    },
    {
      character_id: "lin_qiu",
      event_id: speechEventId,
      kind: "hearsay",
      source_character_id: "chief",
      credibility: 60,
    },
  ]);
  expect(heardByLin).toHaveLength(1);
  expect(
    heardByLin[0]!.memories.filter(({ eventId }) => eventId === speechEventId),
  ).toEqual([
    expect.objectContaining({
      eventId: speechEventId,
      kind: "hearsay",
      sourceCharacterId: "chief",
      summary: expect.stringContaining("村长只说祠堂不安全"),
      credibility: 60,
    }),
  ]);
  const listenerStorage = JSON.stringify(
    db
      .query(
        "SELECT m.*, t.tag FROM memories m LEFT JOIN memory_tags t ON t.memory_id = m.id WHERE m.run_id = ? AND m.character_id = 'lin_qiu'",
      )
      .all(run.id),
  );
  expect(listenerStorage).not.toContain("村长知道失踪者进入过祠堂");
  expect(listenerStorage).not.toContain("chief_only");
  expect(JSON.stringify(heardByLin[0])).not.toContain("村长知道失踪者进入过祠堂");
  expect(JSON.stringify(heardByLin[0])).not.toContain("chief_only");
});

test("direct conversation target experiences the exchange while a bystander witnesses it", async () => {
  const { story, db, run } = await fixture();
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "direct-talk-kind",
    action: {
      type: "talk",
      characterId: "lin_qiu",
      text: "只对你说。",
    },
    model: quietModel,
  });

  expect(
    db
      .query(
        "SELECT character_id, kind FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:root`),
  ).toEqual([
    { character_id: "chief", kind: "witnessed" },
    { character_id: "lin_qiu", kind: "experienced" },
  ]);
});

test("only the phone target uses the phone speech channel while other awakened speech stays local", async () => {
  const { story, db, run } = await fixture();
  const inputs: Record<string, Record<string, unknown>> = {};
  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "mixed-phone-channel",
    action: {
      type: "phone.call",
      characterId: "lin_qiu",
    },
    model: async <T>(request: ModelRequest<T>) => {
      const input = request.input as Record<string, any>;
      const characterId = input.character.id;
      inputs[characterId] = input;
      return {
        characterId,
        speech: `${characterId} replies`,
      } as T;
    },
  });

  expect(Object.hasOwn(inputs.lin_qiu!, "playerAction")).toBe(true);
  expect(Object.hasOwn(inputs.chief!, "playerAction")).toBe(false);
  expect(
    result.events
      .filter(({ type }) => type === "character.spoke")
      .map((event) => ({
        actorId: event.type === "character.spoke" ? event.actorId : "",
        channel: event.type === "character.spoke" ? event.channel : "",
      })),
  ).toEqual([
    { actorId: "chief", channel: "local" },
    { actorId: "lin_qiu", channel: "phone.call" },
  ]);
  expect(result.narrative).toContain("村长: chief replies");
  expect(result.narrative).toContain("林秋: lin_qiu replies");
  expect(
    db
      .query(
        "SELECT character_id, kind FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:root`),
  ).toEqual([{ character_id: "lin_qiu", kind: "experienced" }]);
  expect(
    db
      .query(
        "SELECT character_id, kind FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:speech:lin_qiu`),
  ).toEqual([{ character_id: "lin_qiu", kind: "experienced" }]);
  expect(
    db
      .query(
        "SELECT character_id, kind FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:speech:chief`),
  ).toEqual([
    { character_id: "chief", kind: "experienced" },
    { character_id: "lin_qiu", kind: "hearsay" },
  ]);
});

test("NPC location input reflects projected characters and item holders", async () => {
  const { story, db, run } = await fixture();
  const inputs: Record<string, any> = {};
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    const input = request.input as { character: { id: string }; location: unknown };
    inputs[input.character.id] = input;
    return { characterId: input.character.id } as T;
  };

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "project-characters",
    action: { type: "move", to: "ancestral_hall" },
    model,
  });
  expect(inputs.lin_qiu.location.visibleCharacterIds).toEqual(["lin_qiu"]);
  expect(inputs.chief.location.visibleCharacterIds).toEqual(["chief"]);

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "project-items",
    action: { type: "take", itemId: "rope" },
    model,
  });
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "project-items-interact",
    action: { type: "talk", characterId: "chief", text: "绳子归我了。" },
    model,
  });
  expect(inputs.chief.location.itemIds).toEqual(["evidence"]);
});

test("NPC movement is resolved in stable actor order and committed with perceptions", async () => {
  const { story, db, run } = await fixture();
  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "npc-move",
    action: { type: "wait" },
    model: async <T>(request: ModelRequest<T>) => {
      const characterId = (request.input as { character: { id: string } }).character.id;
      return {
        characterId,
        ...(characterId === "chief"
          ? { proposedAction: { type: "move", to: "ancestral_hall" } }
          : {}),
      } as T;
    },
  });
  expect(loadRun(db, run.id).characterLocations.chief).toBe("ancestral_hall");
  expect(result.events).toContainEqual({
    id: `${run.id}:1:npc:chief`,
    type: "character.moved",
    actorId: "chief",
    from: "village_gate",
    to: "ancestral_hall",
  });
  expect(
    db
      .query(
        "SELECT character_id, location_id FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:npc:chief`),
  ).toContainEqual({
    character_id: "chief",
    location_id: "ancestral_hall",
  });
});

test("beat fixed point recomputes after every stable beat", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.phases.push({ id: "investigation" });
    index.endings = [];
    index.beats = [
      {
        id: "a_advance",
        file: "story/beats/a_advance.json",
        phaseId: "opening",
        requiredFlags: [],
      },
      {
        id: "b_stale",
        file: "story/beats/b_stale.json",
        phaseId: "opening",
        requiredFlags: [],
      },
    ];
  });
  writeFileSync(
    join(root, "story/beats/a_advance.json"),
    JSON.stringify({
      id: "a_advance",
      conditions: [],
      effects: [{ type: "advance_phase", phaseId: "investigation" }],
      narrative: ["阶段改变。"],
    }),
  );
  writeFileSync(
    join(root, "story/beats/b_stale.json"),
    JSON.stringify({
      id: "b_stale",
      conditions: [],
      effects: [{ type: "set_flag", id: "stale_beat_ran", value: true }],
      narrative: ["不应发生。"],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "stale-beat", story);
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "turn",
    action: { type: "wait" },
    model: quietModel,
  });
  expect(loadRun(db, run.id)).toMatchObject({
    phaseId: "investigation",
    flags: {},
  });
  expect(
    db
      .query(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'beat'",
      )
      .all(run.id),
  ).toEqual([{ discovery_id: "a_advance" }]);
});

test("a selected event invalidated by an earlier selected event aborts the whole turn", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    index.recoveryGoals = [];
    index.events = ["a_close", "b_requires_open"].map((id) => ({
      id,
      file: `story/events/${id}.json`,
      phaseId: "opening",
      requiredFlags: ["gate_open"],
      actorIds: [],
      forced: false,
      blockedGoalTags: [],
      trigger: { type: "stagnation", afterTurns: 1 },
    }));
  });
  writeFileSync(
    join(root, "story/events/a_close.json"),
    JSON.stringify({
      id: "a_close",
      summary: "关闭入口。",
      actorIds: [],
      conditions: [{ type: "flag", id: "gate_open", equals: true }],
      effects: [{ type: "set_flag", id: "gate_open", value: false }],
      narrative: [],
    }),
  );
  writeFileSync(
    join(root, "story/events/b_requires_open.json"),
    JSON.stringify({
      id: "b_requires_open",
      summary: "需要入口开启。",
      actorIds: [],
      conditions: [{ type: "flag", id: "gate_open", equals: true }],
      effects: [{ type: "set_flag", id: "stale_event_ran", value: true }],
      narrative: [],
    }),
  );
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "stale-event", story);
  db.query("UPDATE runs SET flags_json = '{\"gate_open\":true}' WHERE id = ?").run(
    run.id,
  );
  const before = tableSnapshot(db);
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "turn",
      action: { type: "wait" },
      model: async <T>(request: ModelRequest<T>) =>
        (request.purpose === "director"
          ? {
              eventIds: ["a_close", "b_requires_open"],
              awakenCharacterIds: [],
              reasonCode: "stalled",
            }
          : {
              characterId: (request.input as { character: { id: string } }).character.id,
            }) as T,
    }),
  ).rejects.toThrow("EVENT_BECAME_INELIGIBLE");
  expect(tableSnapshot(db)).toEqual(before);
});

test("all eligible generic forced events fire deterministically without Director choice", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    index.recoveryGoals = [];
    index.events = ["forced_a", "forced_b"].map((id) => ({
      id,
      file: `story/events/${id}.json`,
      phaseId: "opening",
      requiredFlags: [],
      actorIds: [],
      forced: true,
      blockedGoalTags: [],
    }));
  });
  for (const id of ["forced_a", "forced_b"]) {
    writeFileSync(
      join(root, `story/events/${id}.json`),
      JSON.stringify({
        id,
        summary: id,
        actorIds: [],
        conditions: [],
        effects: [{ type: "set_flag", id, value: true }],
        narrative: [id],
      }),
    );
  }
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "forced", story);
  let directorCalls = 0;
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "turn",
    action: { type: "phone.search", query: "none" },
    model: async <T>(request: ModelRequest<T>) => {
      if (request.purpose === "director") directorCalls += 1;
      return {
        characterId: (request.input as { character: { id: string } }).character.id,
      } as T;
    },
  });
  expect(directorCalls).toBe(0);
  expect(loadRun(db, run.id).flags).toMatchObject({
    forced_a: true,
    forced_b: true,
  });
});

test("insufficient unseen recovery capacity takes the alternate, while repeatable recovery can retry", async () => {
  const insufficientRoot = copiedFixture();
  configureSimpleRecovery(insufficientRoot);
  editJson(insufficientRoot, "story/index.json", (index) => {
    index.recoveryGoals[0].maxRecoveryAttempts = 3;
  });
  const insufficientStory = await StoryRepository.open(insufficientRoot);
  const insufficientDb = openDatabase(":memory:");
  const insufficientRun = await getOrCreateRun(
    insufficientDb,
    "insufficient",
    insufficientStory,
  );
  insufficientDb
    .query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?")
    .run(insufficientRun.id);
  const recoveryModel: JsonModel = async <T>(request: ModelRequest<T>) =>
    (request.purpose === "director"
      ? {
          eventIds: ["power_cut_escape"],
          awakenCharacterIds: ["chief"],
          reasonCode: "blocked_goal",
        }
      : {
          characterId: (request.input as { character: { id: string } }).character.id,
        }) as T;
  for (const requestId of ["one", "two", "alternate"]) {
    await runTurn({
      db: insufficientDb,
      story: insufficientStory,
      runId: insufficientRun.id,
      requestId,
      action: { type: "wait" },
      model: recoveryModel,
    });
  }
  expect(loadRun(insufficientDb, insufficientRun.id).flags.truth_route_active).toBe(
    true,
  );

  const repeatRoot = copiedFixture();
  configureSimpleRecovery(repeatRoot);
  editJson(repeatRoot, "story/index.json", (index) => {
    index.events.find((event: any) => event.id === "power_cut_escape").repeatable =
      true;
    index.recoveryGoals[0].recoveryEventIds = ["power_cut_escape"];
    index.recoveryGoals[0].maxRecoveryAttempts = 2;
  });
  const repeatStory = await StoryRepository.open(repeatRoot);
  const repeatDb = openDatabase(":memory:");
  const repeatRun = await getOrCreateRun(repeatDb, "repeat", repeatStory);
  repeatDb
    .query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?")
    .run(repeatRun.id);
  for (const requestId of ["retry-1", "retry-2", "alternate"]) {
    await runTurn({
      db: repeatDb,
      story: repeatStory,
      runId: repeatRun.id,
      requestId,
      action: { type: "wait" },
      model: recoveryModel,
    });
  }
  expect(loadRun(repeatDb, repeatRun.id).flags.truth_route_active).toBe(true);
  expect(
    repeatDb
      .query(
        "SELECT recovery_counts_json FROM run_engine_state WHERE run_id = ?",
      )
      .get(repeatRun.id),
  ).toEqual({ recovery_counts_json: '{"culprit_reaches_victim":2}' });
});

test("current perceptions and first-awakening memories do not consume the historical quota", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    index.recoveryGoals = [];
    index.events = Array.from({ length: 21 }, (_, index) => ({
      id: `forced_${index}`,
      file: `story/events/forced_${index}.json`,
      phaseId: "opening",
      locationId: "village_gate",
      requiredFlags: [],
      actorIds: ["lin_qiu"],
      forced: true,
      blockedGoalTags: [],
    }));
  });
  for (let index = 0; index < 21; index += 1) {
    writeFileSync(
      join(root, `story/events/forced_${index}.json`),
      JSON.stringify({
        id: `forced_${index}`,
        summary: `forced ${index}`,
        actorIds: ["lin_qiu"],
        conditions: [],
        effects: [],
        narrative: [`forced ${index}`],
      }),
    );
  }
  editJson(root, "characters/lin_qiu.json", (character) => {
    character.initialMemories = Array.from({ length: 25 }, (_, index) => ({
      summary: `initial-${index}`,
      importance: 90,
      credibility: 90,
      tags: ["initial"],
    }));
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "memory-window", story);
  const insert = db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, 'lin_qiu', ?, 'experienced', NULL, 0, 'ancestral_hall', ?, 1, 100)",
  );
  for (let index = 0; index < 25; index += 1) {
    insert.run(
      `older-memory-${index}`,
      run.id,
      `older-${index}`,
      `older-${index}`,
    );
  }
  const receivedIds: Record<string, string[]> = {};
  let observedMetrics: any;
  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "talk",
    action: { type: "talk", characterId: "lin_qiu", text: "direct words" },
    model: async <T>(request: ModelRequest<T>) => {
      const npc = request.input as {
        character: { id: string };
        memories: Array<{ id: string }>;
      };
      receivedIds[npc.character.id] = npc.memories.map(({ id }) => id);
      return { characterId: npc.character.id } as T;
    },
    metricsSink: async (metrics) => {
      observedMetrics = metrics;
    },
  });
  const ids = receivedIds.lin_qiu!;
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain(`${run.id}:1:root:memory:lin_qiu`);
  expect(ids.filter((id) => id.includes(":1:story:forced_") && id.endsWith(":memory:lin_qiu"))).toHaveLength(21);
  expect(ids.filter((id) => id.startsWith(`initial:${run.id}:lin_qiu:`))).toHaveLength(25);
  expect(ids.filter((id) => id.startsWith("older-memory-"))).toHaveLength(20);
  expect(ids).toHaveLength(67);
  expect(observedMetrics.retrievedMemoryIdsByCharacter.lin_qiu).toEqual(ids);
  expect(
    observedMetrics.retrievedMemoryIdsByCharacter.lin_qiu.filter(
      (id: string) => id.includes(":1:story:forced_"),
    ),
  ).toHaveLength(21);
  expect(receivedIds.chief?.some((id) => id.startsWith("older-memory-"))).toBe(
    false,
  );
  expect(
    db
      .query(
        "SELECT count(*) AS count FROM memories WHERE run_id = ? AND character_id = 'lin_qiu' AND event_id LIKE '%:root'",
      )
      .get(run.id),
  ).toEqual({ count: 1 });
});

test("remote speech stays private and phone message memory retains opaque text", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    for (const event of index.events) {
      if (event.trigger?.type === "random") event.actorIds = ["chief"];
    }
  });
  for (const id of ["mist_bell", "crow_shadow"]) {
    editJson(root, `story/events/${id}.json`, (event) => {
      event.actorIds = ["chief"];
    });
  }
  editJson(root, "world/ancestral_hall.json", (location) => {
    location.visibleCharacterIds = ["lin_qiu", "chief"];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "remote-private", story);
  createSqliteStore(db).insertMemories(run.id, ["chief", "lin_qiu"].map((characterId) => ({
    id: "archived-" + characterId,
    eventId: "old-" + characterId,
    characterId, kind: "experienced", importance: 40, credibility: 100,
    locationId: "ancestral_hall", turn: 0, tags: [], archived: true,
    summary: "opaque document in the old archive",
  })));
  const inputs: Record<string, Record<string, unknown>> = {};
  db.query("UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ?").run(
    run.id,
  );
  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "message",
    action: {
      type: "phone.message",
      characterId: "lin_qiu",
      text: "opaque remote message",
    },
    model: async <T>(request: ModelRequest<T>) => {
      const input = request.input as Record<string, any>;
      const characterId = input.character.id;
      inputs[characterId] = input;
      return {
        characterId,
        speech:
          characterId === "chief"
            ? "hidden chief reply"
            : "remote reply",
      } as T;
    },
  });
  expect(Object.hasOwn(inputs.lin_qiu!, "playerAction")).toBe(true);
  expect(Object.hasOwn(inputs.chief!, "playerAction")).toBe(false);
  expect(JSON.stringify(inputs.chief)).not.toContain("opaque remote message");
  expect(JSON.stringify(inputs.lin_qiu)).toContain("archived-lin_qiu");
  expect(JSON.stringify(inputs.chief)).not.toContain("archived-chief");
  expect(result.events).toContainEqual({
    id: `${run.id}:1:speech:chief`,
    type: "character.spoke",
    actorId: "chief",
    text: "hidden chief reply",
    channel: "local",
  });
  expect(result.narrative).toContain("林秋: remote reply");
  expect(result.narrative).not.toContain("lin_qiu: remote reply");
  expect(result.narrative.join(" ")).not.toContain("hidden chief reply");
  expect(
    db
      .query(
        "SELECT character_id FROM memories WHERE run_id = ? AND event_id = ? ORDER BY character_id",
      )
      .all(run.id, `${run.id}:1:speech:chief`),
  ).toEqual([
    { character_id: "chief" },
    { character_id: "lin_qiu" },
  ]);
  expect(
    db
      .query<{ summary: string }, [string]>(
        "SELECT summary FROM memories WHERE run_id = ? AND character_id = 'lin_qiu' AND event_id LIKE '%:root'",
      )
      .get(run.id)?.summary,
  ).toContain("opaque remote message");
});

test("phone search persists only canonical query and rejects pathological raw padding", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "canonical", story);
  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "canonical",
    action: { type: "phone.search", query: "  祠堂  " },
    model: quietModel,
  });
  expect(result.events[0]).toMatchObject({ target: "祠堂" });
  const before = tableSnapshot(db);
  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "padding",
      action: { type: "phone.search", query: " ".repeat(100_000) },
      model: quietModel,
    }),
  ).rejects.toThrow("SEARCH_QUERY_TOO_LONG");
  expect(tableSnapshot(db)).toEqual(before);
});

test("corrupt counters and state JSON fail before any model call", async () => {
  for (const corrupt of [-1, 1.5, "bad"]) {
    const { story, db, run } = await fixture();
    db.run("PRAGMA ignore_check_constraints = ON");
    db.query(
      "UPDATE run_engine_state SET stagnation_count = ? WHERE run_id = ?",
    ).run(corrupt, run.id);
    db.run("PRAGMA ignore_check_constraints = OFF");
    let calls = 0;
    await expect(
      runTurn({
        db,
        story,
        runId: run.id,
        requestId: "corrupt",
        action: { type: "wait" },
        model: async <T>() => {
          calls += 1;
          return {} as T;
        },
      }),
    ).rejects.toThrow("INVALID_STAGNATION_COUNT");
    expect(calls).toBe(0);
  }

  for (const table of ["characters", "items"] as const) {
    const { story, db, run } = await fixture();
    if (table === "items") {
      db.query(
        "INSERT INTO items (run_id, item_id, holder_type, holder_id, state_json) VALUES (?, 'bad-item', 'player', 'player', '[]')",
      ).run(run.id);
    } else {
      db.query(
        "UPDATE characters SET state_json = '[]' WHERE run_id = ? AND character_id = 'chief'",
      ).run(run.id);
    }
    let calls = 0;
    await expect(
      runTurn({
        db,
        story,
        runId: run.id,
        requestId: "bad-state",
        action: { type: "wait" },
        model: async <T>() => {
          calls += 1;
          return {} as T;
        },
      }),
    ).rejects.toThrow(
      table === "items" ? "INVALID_ITEM_STATE" : "INVALID_CHARACTER_STATE",
    );
    expect(calls).toBe(0);
  }
});
