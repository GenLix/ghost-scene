import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import type { TurnMetrics } from "../../src/runtime-harness/metrics";
import {
  runTurn as executeRunTurn,
  type RunTurnInput,
} from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { getOrCreateRun, loadRun } from "../../src/store/runs";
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

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-metrics-story-"));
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
    characterId: String(
      (request.input as { character?: { id?: string } }).character?.id,
    ),
  }) as T;

test("successful turn reports lazy reads, measured model calls, and committed sole-owner memories once", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "metrics-success", story, 3);
  const observed: TurnMetrics[] = [];
  const suppliedMemoryIds: Record<string, string[]> = {};

  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move",
    action: { type: "move", to: "ancestral_hall" },
    model: async <T>(request: ModelRequest<T>) => {
      const input = request.input as {
        character: { id: string };
        memories: Array<{ id: string; characterId: string }>;
      };
      suppliedMemoryIds[input.character.id] = input.memories.map(({ id }) => id);
      expect(
        input.memories.every(
          ({ characterId }) => characterId === input.character.id,
        ),
      ).toBe(true);
      return { characterId: input.character.id } as T;
    },
    metricsSink: (metrics) => {
      observed.push(metrics);
    },
  });

  expect(result.turn).toBe(1);
  expect(observed).toHaveLength(1);
  const metrics = observed[0]!;
  expect(metrics.affectedCharacterIds).toEqual([...metrics.affectedCharacterIds].sort());
  expect(metrics.affectedCharacterIds).toContain("chief");
  expect(metrics.storyChunksRead).toContain("world/village_gate.json");
  expect(new Set(metrics.storyChunksRead)).toEqual(
    new Set([
      "world/village_gate.json",
      "world/ancestral_hall.json",
      "characters/chief.json",
      "characters/lin_qiu.json",
      "story/beats/opening.json",
    ]),
  );
  expect(metrics.storyChunksRead).not.toContain("phone/pages/missing_person.json");
  expect(metrics.modelCalls.length).toBeGreaterThan(0);
  expect(
    metrics.modelCalls.every(
      (call) =>
        call.purpose === "npc" &&
        call.inputBytes > 0 &&
        call.durationMs >= 0,
    ),
  ).toBe(true);
  expect(metrics.totalDurationMs).toBeGreaterThanOrEqual(0);
  expect(metrics.retrievedMemoryIdsByCharacter).toEqual(suppliedMemoryIds);
  expect(
    metrics.retrievedMemoryIdsByCharacter.lin_qiu?.some((id) =>
      metrics.retrievedMemoryIdsByCharacter.chief?.includes(id),
    ),
  ).toBe(false);
  const flattenedMemoryIds = Object.values(metrics.memoryIdsByCharacter).flat();
  expect(new Set(flattenedMemoryIds).size).toBe(flattenedMemoryIds.length);
  for (const [characterId, memoryIds] of Object.entries(
    metrics.memoryIdsByCharacter,
  )) {
    expect(
      db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM memories WHERE run_id = ? AND character_id = ? ORDER BY id",
        )
        .all(run.id, characterId)
        .map(({ id }) => id)
        .filter((id) => memoryIds.includes(id))
        .sort(),
    ).toEqual([...memoryIds].sort());
  }

  await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move",
    action: { type: "wait" },
    model: async () => {
      throw new Error("committed fast path called model");
    },
    metricsSink: (retryMetrics) => {
      observed.push(retryMetrics);
    },
  });
  expect(observed).toHaveLength(1);
});

async function directorFailureFixture() {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.recoveryGoals = [];
    index.endings = [];
    index.events = ["one", "two"].map((id) => ({
      id,
      file: `story/events/${id}.json`,
      phaseId: "opening",
      locationId: "village_gate",
      requiredFlags: [],
      actorIds: [],
      forced: false,
      blockedGoalTags: [],
      trigger: { type: "stagnation", afterTurns: 1 },
    }));
  });
  for (const id of ["one", "two"]) {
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
  const run = await getOrCreateRun(db, "metrics-director", story, 4);
  return { story, db, run };
}

test("post-response Director rejection emits a partial metric and commits nothing", async () => {
  const { story, db, run } = await directorFailureFixture();
  const before = tableSnapshot(db);
  const observed: TurnMetrics[] = [];

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "bad-director",
      action: { type: "wait" },
      model: async <T>() =>
        ({
          eventIds: ["invented"],
          awakenCharacterIds: [],
          reasonCode: "stalled",
        }) as T,
      metricsSink: (metrics) => {
        observed.push(metrics);
      },
    }),
  ).rejects.toThrow("MODEL_OUTPUT_INVALID");

  expect(tableSnapshot(db)).toEqual(before);
  expect(observed).toHaveLength(1);
  expect(observed[0]!.rejectedProposals).toEqual([
    { source: "director", code: "MODEL_OUTPUT_INVALID" },
  ]);
  expect(observed[0]!.modelCalls).toHaveLength(1);
  expect(observed[0]!.modelCalls[0]!.purpose).toBe("director");
});

test("recovery cardinality rejection is recorded exactly once after a Director response", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.endings = [];
    const recoveryIds = new Set([
      "power_cut_escape",
      "accomplice_distraction",
      "culprit_remains_bound",
    ]);
    index.events = index.events
      .filter((event: any) => recoveryIds.has(event.id))
      .map((event: any) => {
        const entry = {
          ...event,
          locationId: "village_gate",
          forced: false,
        };
        delete entry.trigger;
        return entry;
      });
  });
  for (const eventId of [
    "power_cut_escape",
    "accomplice_distraction",
    "culprit_remains_bound",
  ]) {
    editJson(root, `story/events/${eventId}.json`, (event) => {
      event.conditions = [
        { type: "flag", id: "culprit_bound", equals: true },
      ];
    });
  }
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "metrics-cardinality", story, 8);
  db.query("UPDATE runs SET flags_json = '{\"culprit_bound\":true}' WHERE id = ?").run(
    run.id,
  );
  const before = tableSnapshot(db);
  const observed: TurnMetrics[] = [];

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "two-recoveries",
      action: { type: "wait" },
      model: async <T>(request: ModelRequest<T>) =>
        (request.purpose === "director"
          ? {
              eventIds: ["power_cut_escape", "accomplice_distraction"],
              awakenCharacterIds: ["chief"],
              reasonCode: "blocked_goal",
            }
          : {
              characterId: (request.input as { character: { id: string } }).character.id,
            }) as T,
      metricsSink: (metrics) => {
        observed.push(metrics);
      },
    }),
  ).rejects.toThrow("INVALID_RECOVERY_PLAN");

  expect(tableSnapshot(db)).toEqual(before);
  expect(observed).toHaveLength(1);
  expect(observed[0]!.rejectedProposals).toEqual([
    { source: "director", code: "INVALID_RECOVERY_PLAN" },
  ]);
});

test("post-response NPC rejection is observable while transport errors are not proposals", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);

  for (const transportFailure of [false, true]) {
    const db = openDatabase(":memory:");
    const run = await getOrCreateRun(
      db,
      `metrics-npc-${transportFailure}`,
      story,
      5,
    );
    const before = tableSnapshot(db);
    const observed: TurnMetrics[] = [];
    await expect(
      runTurn({
        db,
        story,
        runId: run.id,
        requestId: "bad-npc",
        action: { type: "wait" },
        model: async <T>() => {
          if (transportFailure) throw new Error("transport unavailable");
          return { invented: true } as T;
        },
        metricsSink: (metrics) => {
          observed.push(metrics);
        },
      }),
    ).rejects.toThrow(
      transportFailure ? "transport unavailable" : "NPC_DECISION_INVALID",
    );
    expect(tableSnapshot(db)).toEqual(before);
    expect(observed).toHaveLength(1);
    expect(
      observed[0]!.rejectedProposals.every(
        ({ source, code }) =>
          source === "npc" && code === "NPC_DECISION_INVALID",
      ),
    ).toBe(true);
    expect(observed[0]!.rejectedProposals.length > 0).toBe(!transportFailure);
  }
});

test("a failing optional metrics sink cannot change game authority", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.beats = [];
    index.events = [];
    index.recoveryGoals = [];
    index.endings = [];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "metrics-sink", story, 6);

  await expect(
    runTurn({
      db,
      story,
      runId: run.id,
      requestId: "sink",
      action: { type: "wait" },
      model: quietModel,
      metricsSink: () => {
        throw new Error("sink unavailable");
      },
    }),
  ).resolves.toMatchObject({ turn: 1 });
});
