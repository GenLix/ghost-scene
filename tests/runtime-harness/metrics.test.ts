import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import type { TurnMetrics } from "../../src/runtime-harness/metrics";
import { runTurn } from "../../src/runtime-harness/run-turn";
import { openDatabase } from "../../src/store/database";
import { getOrCreateRun } from "../../src/store/runs";
import { StoryRepository } from "../../src/story/repository";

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

  const result = await runTurn({
    db,
    story,
    runId: run.id,
    requestId: "move",
    action: { type: "move", to: "ancestral_hall" },
    model: quietModel,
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
