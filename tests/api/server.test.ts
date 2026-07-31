import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import type { TurnResult } from "../../src/contracts";
import type {
  TurnMetrics,
  TurnMetricsSink,
} from "../../src/runtime-harness/metrics";
import { createHandler } from "../../src/server";
import { openDatabase } from "../../src/store/database";
import { commitTurn } from "../../src/store/runs";
import { StoryRepository } from "../../src/story/repository";

const scriptedModel: JsonModel = async <T>(request: ModelRequest<T>) =>
  (request.purpose === "director"
    ? {
        eventIds: [],
        awakenCharacterIds: [],
        reasonCode: "none",
      }
    : {
        characterId: String(
          (request.input as { character: { id: string } }).character.id,
        ),
      }) as T;

async function fixture(
  root = "stories/fixture",
  model: JsonModel = scriptedModel,
  options: {
    limits?: {
      maxConcurrentTurns: number;
      turnsPerMinute: number;
      newRunsPerMinute: number;
    };
    now?: () => number;
    metricsSink?: TurnMetricsSink;
  } = {},
) {
  const db = openDatabase(":memory:");
  const story = await StoryRepository.open(root);
  return {
    db,
    story,
    handler: createHandler({ db, story, model, ...options }),
  };
}

test("HTTP turns preserve complete metrics without player or model text", async () => {
  const observed: TurnMetrics[] = [];
  const playerSentinel = "PLAYER_TEXT_MUST_NOT_ENTER_METRICS";
  const modelSentinel = "MODEL_TEXT_MUST_NOT_ENTER_METRICS";
  const model: JsonModel = async <T>(request: ModelRequest<T>) =>
    (request.purpose === "director"
      ? {
          eventIds: [],
          awakenCharacterIds: [],
          reasonCode: "none",
        }
      : {
          characterId: String(
            (request.input as { character: { id: string } }).character.id,
          ),
          speech: modelSentinel,
        }) as T;
  const { handler } = await fixture("stories/fixture", model, {
    metricsSink: (metrics) => {
      observed.push(metrics);
    },
  });
  const installationId = crypto.randomUUID();
  const game = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  const response = await handler(
    turn(installationId, game.runId, crypto.randomUUID(), {
      type: "talk",
      characterId: "chief",
      text: playerSentinel,
    }),
  );

  expect(response.status).toBe(200);
  expect(observed).toHaveLength(1);
  expect(Object.keys(observed[0]!).sort()).toEqual([
    "affectedCharacterIds",
    "memoryIdsByCharacter",
    "modelCalls",
    "rejectedProposals",
    "retrievedMemoryIdsByCharacter",
    "storyChunksRead",
    "totalDurationMs",
  ]);
  expect(observed[0]!.affectedCharacterIds).toContain("chief");
  expect(observed[0]!.storyChunksRead.length).toBeGreaterThan(0);
  expect(observed[0]!.modelCalls.some(({ characterId }) => characterId === "chief")).toBe(true);
  expect(Object.keys(observed[0]!.retrievedMemoryIdsByCharacter)).toContain("chief");
  const serialized = JSON.stringify(observed[0]);
  expect(serialized).not.toContain(playerSentinel);
  expect(serialized).not.toContain(modelSentinel);
});

test("HTTP committed retries do not emit duplicate metrics", async () => {
  const observed: TurnMetrics[] = [];
  const { handler } = await fixture("stories/fixture", scriptedModel, {
    metricsSink: (metrics) => {
      observed.push(metrics);
    },
  });
  const installationId = crypto.randomUUID();
  const game = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const requestId = crypto.randomUUID();
  const request = () =>
    turn(installationId, game.runId, requestId, { type: "wait" });

  expect((await handler(request())).status).toBe(200);
  expect((await handler(request())).status).toBe(200);
  expect(observed).toHaveLength(1);
});

test("HTTP metrics sink failures never change game authority", async () => {
  let sinkCalls = 0;
  const { db, handler } = await fixture("stories/fixture", scriptedModel, {
    metricsSink: () => {
      sinkCalls += 1;
      throw new Error("metrics unavailable");
    },
  });
  const installationId = crypto.randomUUID();
  const game = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  expect(
    (
      await handler(
        turn(installationId, game.runId, crypto.randomUUID(), {
          type: "wait",
        }),
      )
    ).status,
  ).toBe(200);
  expect(sinkCalls).toBe(1);
  expect(loadCurrentRun(db)).toEqual({ id: game.runId, turn: 1 });
});

test("HTTP preserves model-output rejection metrics while hiding provider details", async () => {
  const observed: TurnMetrics[] = [];
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (request.purpose === "director") {
      return {
        eventIds: [],
        awakenCharacterIds: [],
        reasonCode: "none",
      } as T;
    }
    const characterId = String(
      (request.input as { character: { id: string } }).character.id,
    );
    if (characterId === "chief") throw new Error("MODEL_OUTPUT_INVALID");
    return { characterId } as T;
  };
  const { db, handler } = await fixture("stories/fixture", model, {
    metricsSink: (metrics) => {
      observed.push(metrics);
    },
  });
  const installationId = crypto.randomUUID();
  const game = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  const response = await handler(
    turn(installationId, game.runId, crypto.randomUUID(), {
      type: "talk",
      characterId: "chief",
      text: "opaque player text",
    }),
  );

  expect(response.status).toBe(502);
  expect(await json(response)).toEqual({ error: "MODEL_FAILURE" });
  expect(observed).toHaveLength(1);
  expect(observed[0]!.rejectedProposals).toEqual([
    { source: "npc", code: "MODEL_OUTPUT_INVALID" },
  ]);
  expect(loadCurrentRun(db)).toEqual({ id: game.runId, turn: 0 });
  expect(tableCount(db, "turn_requests")).toBe(0);
});

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-api-story-"));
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

function headers(
  installationId: string = crypto.randomUUID(),
): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-installation-id": installationId,
  };
}

function turn(
  installationId: string,
  runId: string,
  requestId: string,
  action: unknown,
  extra: Record<string, unknown> = {},
): Request {
  return new Request("http://test/api/game/turn", {
    method: "POST",
    headers: headers(installationId),
    body: JSON.stringify({
      runId,
      requestId,
      expectedTurn: extra.expectedTurn ?? 0,
      action,
      ...extra,
    }),
  });
}

function restartRequest(
  installationId: string,
  request:
    | { mode: "current"; expectedRunId: string }
    | { mode: "upgrade" },
): Request {
  return new Request("http://test/api/game/restart", {
    method: "POST",
    headers: headers(installationId),
    body: JSON.stringify(request),
  });
}

async function json(response: Response): Promise<any> {
  return response.json();
}

function tableCount(db: Database, table: string): number {
  return db
    .query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`)
    .get()!.count;
}

function loadCurrentRun(db: Database): { id: string; turn: number } {
  return db.query<{ id: string; turn: number }, []>("SELECT id, turn FROM runs").get()!;
}

function delayNextLocation(
  story: StoryRepository,
  when: () => boolean = () => true,
): { entered: Promise<void>; release: () => void } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadLocation = story.loadLocation.bind(story);
  let armed = true;
  story.loadLocation = async (id) => {
    const location = await loadLocation(id);
    if (armed && when()) {
      armed = false;
      enter();
      await gate;
    }
    return location;
  };
  return { entered, release };
}

function delayNextPhoneIndex(
  story: StoryRepository,
  error?: Error,
): { entered: Promise<void>; release: () => void } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadPhoneIndex = story.loadPhoneIndex.bind(story);
  story.loadPhoneIndex = async () => {
    const index = await loadPhoneIndex();
    enter();
    await gate;
    if (error) throw error;
    return index;
  };
  return { entered, release };
}

test("strict game boundaries reject bad identities, JSON, actions, and extra fields", async () => {
  const { handler } = await fixture();
  expect((await handler(new Request("http://test/api/game"))).status).toBe(400);
  expect(
    (
      await handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": "not-a-uuid" },
        }),
      )
    ).status,
  ).toBe(400);

  const installationId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const invalidJson = await handler(
    new Request("http://test/api/game/turn", {
      method: "POST",
      headers: headers(installationId),
      body: "{",
    }),
  );
  expect(invalidJson.status).toBe(400);
  expect(await json(invalidJson)).toEqual({ error: "INVALID_JSON" });

  for (const body of [
    { runId, requestId: "bad", expectedTurn: 0, action: { type: "wait" } },
    { runId: "bad", requestId: crypto.randomUUID(), expectedTurn: 0, action: { type: "wait" } },
    { requestId: crypto.randomUUID(), expectedTurn: 0, action: { type: "wait" } },
    { runId, requestId: crypto.randomUUID(), expectedTurn: 0, action: { type: "dance" } },
    {
      runId,
      requestId: crypto.randomUUID(),
      expectedTurn: 0,
      action: { type: "move", to: "x".repeat(129) },
    },
    {
      runId,
      requestId: crypto.randomUUID(),
      expectedTurn: 0,
      action: { type: "move", to: " padded" },
    },
    { runId, requestId: crypto.randomUUID(), expectedTurn: 0, action: { type: "wait", extra: true } },
    { runId, requestId: crypto.randomUUID(), expectedTurn: 0, action: { type: "wait" }, extra: true },
    { runId, requestId: crypto.randomUUID(), action: { type: "wait" } },
    { runId, requestId: crypto.randomUUID(), expectedTurn: -1, action: { type: "wait" } },
    { runId, requestId: crypto.randomUUID(), expectedTurn: 0.5, action: { type: "wait" } },
    { runId, requestId: crypto.randomUUID(), expectedTurn: "0", action: { type: "wait" } },
  ]) {
    const response = await handler(
      new Request("http://test/api/game/turn", {
        method: "POST",
        headers: headers(installationId),
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(400);
    expect(await json(response)).toEqual({ error: "INVALID_REQUEST" });
  }

  const atIdLimit = await handler(
    turn(installationId, runId, crypto.randomUUID(), {
      type: "move",
      to: "x".repeat(128),
    }),
  );
  expect(atIdLimit.status).toBe(409);
  expect(await json(atIdLimit)).toEqual({ error: "RUN_MISMATCH" });
});

test.each([
  {
    maxConcurrentTurns: 0,
    turnsPerMinute: 1,
    newRunsPerMinute: 1,
  },
  {
    maxConcurrentTurns: 1,
    turnsPerMinute: 1.5,
    newRunsPerMinute: 1,
  },
  {
    maxConcurrentTurns: 1,
    turnsPerMinute: 1,
    newRunsPerMinute: Number.POSITIVE_INFINITY,
  },
])("invalid anonymous cost limits fail handler startup", async (limits) => {
  await expect(
    fixture("stories/fixture", scriptedModel, { limits }),
  ).rejects.toThrow("SERVER_LIMIT_CONFIG_INVALID");
});

test("new-run admission is global, includes restart, and rolls after one minute", async () => {
  let now = 100_000;
  const { db, handler } = await fixture(
    "stories/fixture",
    scriptedModel,
    {
      limits: {
        maxConcurrentTurns: 1,
        turnsPerMinute: 1,
        newRunsPerMinute: 2,
      },
      now: () => now,
    },
  );
  const firstInstallation = crypto.randomUUID();
  const secondInstallation = crypto.randomUUID();
  const first = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": firstInstallation },
      }),
    ),
  );
  const restarted = await json(
    await handler(
      restartRequest(firstInstallation, {
        mode: "current",
        expectedRunId: first.runId,
      }),
    ),
  );
  expect(restarted.runId).not.toBe(first.runId);

  const rejected = await handler(
    new Request("http://test/api/game", {
      headers: { "x-installation-id": secondInstallation },
    }),
  );
  expect(rejected.status).toBe(429);
  expect(await json(rejected)).toEqual({ error: "RATE_LIMITED" });
  expect(tableCount(db, "runs")).toBe(1);
  expect(
    db
      .query("SELECT 1 FROM runs WHERE installation_id = ?")
      .get(secondInstallation),
  ).toBeNull();
  const rejectedRestart = await handler(
    restartRequest(firstInstallation, {
      mode: "current",
      expectedRunId: restarted.runId,
    }),
  );
  expect(rejectedRestart.status).toBe(429);
  expect(loadCurrentRun(db)).toEqual({ id: restarted.runId, turn: 0 });

  now += 60_001;
  expect(
    (
      await handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": secondInstallation },
        }),
      )
    ).status,
  ).toBe(200);
  expect(tableCount(db, "runs")).toBe(2);
});

test("deterministic turns do not consume model admission", async () => {
  const root = copiedFixture();
  editJson(root, "story/index.json", (index) => {
    index.events = index.events.filter(
      (event: { trigger?: { type?: string } }) =>
        event.trigger?.type !== "random",
    );
  });
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return scriptedModel(request);
  };
  const { handler } = await fixture(root, model, {
    limits: {
      maxConcurrentTurns: 1,
      turnsPerMinute: 1,
      newRunsPerMinute: 10,
    },
  });
  const installation = crypto.randomUUID();
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const deterministic = await handler(
    turn(installation, view.runId, crypto.randomUUID(), {
      type: "phone.search",
      query: "失踪",
    }),
  );
  expect(deterministic.status).toBe(200);
  expect(modelCalls).toBe(0);

  const firstModelTurn = await handler(
    turn(
      installation,
      view.runId,
      crypto.randomUUID(),
      {
        type: "talk",
        characterId: "chief",
        text: "开门",
      },
      { expectedTurn: 1 },
    ),
  );
  expect(firstModelTurn.status).toBe(200);
  expect(modelCalls).toBeGreaterThan(0);
  const callsAfterAdmission = modelCalls;

  const rejected = await handler(
    turn(
      installation,
      view.runId,
      crypto.randomUUID(),
      {
        type: "talk",
        characterId: "chief",
        text: "再说一次",
      },
      { expectedTurn: 2 },
    ),
  );
  expect(rejected.status).toBe(429);
  expect(modelCalls).toBe(callsAfterAdmission);
});

test("one deferred model-backed turn holds the global concurrency slot without partial state", async () => {
  let modelCalls = 0;
  let enteredModel!: () => void;
  let releaseModel!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredModel = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseModel = resolve;
  });
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    if (modelCalls === 1) {
      enteredModel();
    }
    await gate;
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model, {
    limits: {
      maxConcurrentTurns: 1,
      turnsPerMinute: 1,
      newRunsPerMinute: 10,
    },
  });
  const installations = [crypto.randomUUID(), crypto.randomUUID()];
  const views = await Promise.all(
    installations.map((installation) =>
      handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installation },
        }),
      ).then(json),
    ),
  );
  const firstRequestId = crypto.randomUUID();
  const makeFirst = () =>
    turn(installations[0]!, views[0].runId, firstRequestId, {
      type: "talk",
      characterId: "chief",
      text: "第一条",
    });
  const firstTurn = handler(makeFirst());
  await entered;
  const duplicate = handler(makeFirst());
  await Promise.resolve();
  await Promise.resolve();
  const callsWhileHeld = modelCalls;
  expect(callsWhileHeld).toBeGreaterThan(1);

  const rejected = await handler(
    turn(installations[1]!, views[1].runId, crypto.randomUUID(), {
      type: "talk",
      characterId: "chief",
      text: "第二条",
    }),
  );
  expect(rejected.status).toBe(429);
  expect(await json(rejected)).toEqual({ error: "RATE_LIMITED" });
  expect(modelCalls).toBe(callsWhileHeld);
  expect(
    db
      .query<{ turn: number }, [string]>(
        "SELECT turn FROM runs WHERE id = ?",
      )
      .get(views[1].runId),
  ).toEqual({ turn: 0 });
  expect(tableCount(db, "turn_requests")).toBe(0);
  expect(tableCount(db, "memories")).toBe(0);

  releaseModel();
  expect((await firstTurn).status).toBe(200);
  expect((await duplicate).status).toBe(200);
  expect(
    db
      .query<{ turn: number }, [string]>(
        "SELECT turn FROM runs WHERE id = ?",
      )
      .get(views[1].runId),
  ).toEqual({ turn: 0 });
  expect(tableCount(db, "turn_requests")).toBe(1);
});

test("model timeout returns 503 without committing a partial turn", async () => {
  const model: JsonModel = async () => {
    throw new Error("MODEL_TIMEOUT");
  };
  const { db, handler } = await fixture("stories/fixture", model);
  const installationId = crypto.randomUUID();
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  const response = await handler(
    turn(installationId, view.runId, crypto.randomUUID(), { type: "wait" }),
  );
  expect(response.status).toBe(503);
  expect(await json(response)).toEqual({ error: "MODEL_UNAVAILABLE" });
  expect(loadCurrentRun(db)).toEqual({ id: view.runId, turn: 0 });
  expect(tableCount(db, "turn_requests")).toBe(0);
});

test("a fast NPC failure holds admission until every parallel model call settles", async () => {
  let modelCalls = 0;
  let firstWave = true;
  let fastFailed!: () => void;
  let deferredEntered!: () => void;
  let releaseDeferred!: () => void;
  const failed = new Promise<void>((resolve) => {
    fastFailed = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    deferredEntered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseDeferred = resolve;
  });
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    if (firstWave && request.purpose === "npc") {
      const characterId = String(
        (request.input as { character: { id: string } }).character.id,
      );
      if (characterId === "chief") {
        fastFailed();
        throw new Error("fast failure");
      }
      if (characterId === "lin_qiu") {
        deferredEntered();
        await gate;
        throw new Error("deferred failure");
      }
    }
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model, {
    limits: {
      maxConcurrentTurns: 1,
      turnsPerMinute: 10,
      newRunsPerMinute: 10,
    },
  });
  const installations = [crypto.randomUUID(), crypto.randomUUID()];
  const views = await Promise.all(
    installations.map((installation) =>
      handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installation },
        }),
      ).then(json),
    ),
  );
  const firstTurn = handler(
    turn(installations[0]!, views[0].runId, crypto.randomUUID(), {
      type: "talk",
      characterId: "chief",
      text: "第一条",
    }),
  );
  await Promise.all([failed, entered]);
  for (let flush = 0; flush < 8; flush += 1) await Promise.resolve();
  const callsWhilePending = modelCalls;
  expect(callsWhilePending).toBeGreaterThan(1);

  const secondRequestId = crypto.randomUUID();
  const makeSecond = () =>
    turn(installations[1]!, views[1].runId, secondRequestId, {
      type: "talk",
      characterId: "chief",
      text: "第二条",
    });
  const rejected = await handler(makeSecond());
  try {
    expect(rejected.status).toBe(429);
    expect(await json(rejected)).toEqual({ error: "RATE_LIMITED" });
    expect(modelCalls).toBe(callsWhilePending);
    expect(
      db
        .query<{ turn: number }, [string]>(
          "SELECT turn FROM runs WHERE id = ?",
        )
        .get(views[1].runId),
    ).toEqual({ turn: 0 });
  } finally {
    firstWave = false;
    releaseDeferred();
  }

  expect((await firstTurn).status).toBe(502);
  expect((await handler(makeSecond())).status).toBe(200);
  expect(
    db
      .query<{ turn: number }, [string]>(
        "SELECT turn FROM runs WHERE id = ?",
      )
      .get(views[1].runId),
  ).toEqual({ turn: 1 });
});

test("committed retries are admission-free while unique turns use the rolling window", async () => {
  let now = 100_000;
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model, {
    limits: {
      maxConcurrentTurns: 1,
      turnsPerMinute: 1,
      newRunsPerMinute: 10,
    },
    now: () => now,
  });
  const installation = crypto.randomUUID();
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const requestId = crypto.randomUUID();
  const makeFirst = () =>
    turn(installation, view.runId, requestId, {
      type: "talk",
      characterId: "chief",
      text: "同一封信",
    });
  expect((await handler(makeFirst())).status).toBe(200);
  const callsAfterCommit = modelCalls;
  expect((await handler(makeFirst())).status).toBe(200);
  expect(modelCalls).toBe(callsAfterCommit);

  const nextRequestId = crypto.randomUUID();
  const makeNext = () =>
    turn(
      installation,
      view.runId,
      nextRequestId,
      {
        type: "talk",
        characterId: "chief",
        text: "下一封信",
      },
      { expectedTurn: 1 },
    );
  const rejected = await handler(makeNext());
  expect(rejected.status).toBe(429);
  expect(await json(rejected)).toEqual({ error: "RATE_LIMITED" });
  expect(modelCalls).toBe(callsAfterCommit);
  expect(loadCurrentRun(db).turn).toBe(1);
  expect(tableCount(db, "turn_requests")).toBe(1);

  now += 60_001;
  expect((await handler(makeNext())).status).toBe(200);
  expect(loadCurrentRun(db).turn).toBe(2);
  expect(tableCount(db, "turn_requests")).toBe(2);
});

test("turn requires JSON media type before creating a run or calling the model", async () => {
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model);
  const request = (
    contentType: string | undefined,
    installationId = crypto.randomUUID(),
    runId = crypto.randomUUID(),
  ) =>
    new Request("http://test/api/game/turn", {
      method: "POST",
      headers: {
        ...(contentType === undefined
          ? {}
          : { "content-type": contentType }),
        "x-installation-id": installationId,
      },
      body: new TextEncoder().encode(
        JSON.stringify({
          runId,
          requestId: crypto.randomUUID(),
          expectedTurn: 0,
          action: { type: "wait" },
        }),
      ),
    });
  const rejected = [
    undefined,
    "text/plain",
    "application/json;",
    "application/json; charset",
    "application/json; charset=",
    "application/json; charset=utf-8;garbage",
    "application/json; charset=iso-8859-1",
    "application/json; charset=utf-8; foo=bar",
    "application/json; charset=utf-8; charset=utf-8",
    'application/json; charset="utf-8";',
    "application/json; charset='utf-8'",
    "; charset=utf-8",
  ];
  for (const response of await Promise.all(
    rejected.map((contentType) => handler(request(contentType))),
  )) {
    expect(response.status).toBe(415);
    expect(await json(response)).toEqual({
      error: "UNSUPPORTED_MEDIA_TYPE",
    });
  }
  expect(tableCount(db, "runs")).toBe(0);
  expect(modelCalls).toBe(0);

  const accepted = [
    "application/json",
    "Application/JSON ; Charset = UTF-8",
    'application/json; charset="UTF-8"',
  ];
  for (const contentType of accepted) {
    const installationId = crypto.randomUUID();
    const view = await json(
      await handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installationId },
        }),
      ),
    );
    const response = await handler(
      request(contentType, installationId, view.runId),
    );
    expect(response.status).toBe(200);
  }
  expect(tableCount(db, "runs")).toBe(accepted.length);
});

test("an unbound turn cannot create any run state or call the model", async () => {
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model);

  const response = await handler(
    turn(
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      { type: "wait" },
    ),
  );

  expect(response.status).toBe(409);
  expect(await json(response)).toEqual({ error: "RUN_MISMATCH" });
  expect(
    Object.fromEntries(
      [
        "runs",
        "run_engine_state",
        "run_random_state",
        "characters",
        "items",
        "discoveries",
        "turn_requests",
        "memories",
      ].map((table) => [table, tableCount(db, table)]),
    ),
  ).toEqual({
    runs: 0,
    run_engine_state: 0,
    run_random_state: 0,
    characters: 0,
    items: 0,
    discoveries: 0,
    turn_requests: 0,
    memories: 0,
  });
  expect(modelCalls).toBe(0);
});

test("declared and streamed bodies over 16 KiB are rejected and the stream is cancelled", async () => {
  const { handler } = await fixture();
  const installationId = crypto.randomUUID();
  const declared = await handler(
    new Request("http://test/api/game/turn", {
      method: "POST",
      headers: {
        ...headers(installationId),
        "content-length": String(16 * 1024 + 1),
      },
      body: "{}",
    }),
  );
  expect(declared.status).toBe(413);
  expect(await json(declared)).toEqual({ error: "REQUEST_BODY_TOO_LARGE" });

  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(16 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamed = await handler(
    new Request("http://test/api/game/turn", {
      method: "POST",
      headers: headers(installationId),
      body,
    }),
  );
  expect(streamed.status).toBe(413);
  expect(await json(streamed)).toEqual({ error: "REQUEST_BODY_TOO_LARGE" });
  expect(cancelled).toBe(true);
});

test("routes enforce methods, hide notebook, and preserve health without installation identity", async () => {
  const { handler } = await fixture();
  const installationId = crypto.randomUUID();
  const health = await handler(new Request("http://test/api/health"));
  expect(health.status).toBe(200);
  expect(await json(health)).toEqual({ ok: true });

  for (const request of [
    new Request("http://test/api/game", {
      method: "POST",
      headers: headers(installationId),
    }),
    new Request("http://test/api/game/turn", {
      headers: headers(installationId),
    }),
    new Request("http://test/api/game/restart", {
      headers: headers(installationId),
    }),
    new Request("http://test/api/story/assets/village-gate.svg", {
      method: "POST",
    }),
  ]) {
    expect((await handler(request)).status).toBe(405);
  }
  expect(
    (await handler(new Request("http://test/api/notebook"))).status,
  ).toBe(404);
  expect(
    (await handler(new Request("http://test/unknown"))).status,
  ).toBe(404);
});

test("GET creates and reuses one run and returns only a whitelist game view", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const request = () =>
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installationId },
    });
  const first = await handler(request());
  const firstText = await first.text();
  const firstView = JSON.parse(firstText);
  const secondView = await json(await handler(request()));
  const normalizedView = structuredClone(firstView);
  normalizedView.scene.image = new URL(
    normalizedView.scene.image,
    "http://test",
  ).pathname;
  for (const character of normalizedView.presentCharacters) {
    character.image = new URL(character.image, "http://test").pathname;
  }

  expect(first.status).toBe(200);
  expect(secondView.runId).toBe(firstView.runId);
  expect(tableCount(db, "runs")).toBe(1);
  expect(normalizedView).toEqual({
    runId: firstView.runId,
    story: { id: "fixture", title: "雾村" },
    turn: 0,
    scene: {
      id: "village_gate",
      name: "村口",
      description: "浓雾压在村口的石牌坊上。",
      image: "/api/story/assets/village-gate.svg",
    },
    exits: [{ id: "ancestral_hall", name: "祠堂" }],
    presentCharacters: [
      {
        id: "chief",
        name: "村长",
        image: "/api/story/assets/chief.svg",
      },
      {
        id: "lin_qiu",
        name: "林秋",
        image: "/api/story/assets/lin-qiu.svg",
      },
    ],
    visibleItems: [],
    inventory: [],
    confirmedMap: {
      nodes: [
        { id: "ancestral_hall", name: "祠堂" },
        { id: "village_gate", name: "村口" },
      ],
      edges: [["ancestral_hall", "village_gate"]],
    },
    phone: true,
    narrative: [],
  });
  for (const secret of [
    "installationId",
    "phaseId",
    "flags",
    "characterLocations",
    "state",
    "memories",
    "tags",
    "belief",
    "profile",
    "goals",
    "abilities",
    "relationships",
    "protagonist",
    "background",
    "initialMemories",
    "events",
    "eventId",
    "beatId",
    "recovery",
    "director",
    "chief_only",
    "村长知道失踪者进入过祠堂。",
  ]) {
    expect(firstText.toLocaleLowerCase()).not.toContain(
      secret.toLocaleLowerCase(),
    );
  }
});

test("game projection exposes portraits only for dynamically visible characters", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const request = () =>
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installationId },
    });
  const initial = await json(await handler(request()));
  db.query(
    "UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'chief'",
  ).run(initial.runId);

  const response = await handler(request());
  const text = await response.text();
  expect(response.status).toBe(200);
  const presentCharacters = JSON.parse(text).presentCharacters;
  for (const character of presentCharacters) {
    character.image = new URL(character.image, "http://test").pathname;
  }
  expect(presentCharacters).toEqual([
    {
      id: "lin_qiu",
      name: "林秋",
      image: "/api/story/assets/lin-qiu.svg",
    },
  ]);
  expect(text).not.toContain("chief.svg");
});

test("game projection skips item definitions when no item is visible or held", async () => {
  const { story, handler } = await fixture();
  const installationId = crypto.randomUUID();

  const { value: response, reads } = await story.captureReads(() =>
    handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  expect(response.status).toBe(200);
  expect((await json(response)).visibleItems).toEqual([]);
  expect(reads).not.toContain("items.json");
});

test("game projection takes its public story identity and title from the manifest", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.id = "paper_moon_manor";
    manifest.title = "纸月山庄";
  });
  const { handler } = await fixture(root);

  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": crypto.randomUUID() },
      }),
    ),
  );

  expect(view.story).toEqual({
    id: "paper_moon_manor",
    title: "纸月山庄",
  });
});

test("game projection reads item definitions when a visible item needs a name", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialItemHolders.find(
      ({ itemId }: { itemId: string }) => itemId === "rope",
    ).holder = { type: "location", id: "village_gate" };
  });
  editJson(root, "world/village_gate.json", (location) => {
    location.itemIds = ["rope"];
  });
  editJson(root, "items.json", (items) => {
    items.find(({ id }: { id: string }) => id === "rope").initialHolder = {
      type: "location",
      id: "village_gate",
    };
  });
  const { story, handler } = await fixture(root);

  const { value: response, reads } = await story.captureReads(() =>
    handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": crypto.randomUUID() },
      }),
    ),
  );

  expect(response.status).toBe(200);
  expect((await json(response)).visibleItems).toEqual([
    { id: "rope", name: "麻绳", actions: ["inspect", "take"] },
  ]);
  expect(reads).toContain("items.json");
});

test("turn returns a fresh view, is idempotent under concurrency, and never returns events", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const makeRequest = () =>
    turn(installationId, initial.runId, requestId, {
      type: "move",
      to: "ancestral_hall",
    });
  const [left, right] = await Promise.all([
    handler(makeRequest()),
    handler(makeRequest()),
  ]);
  const leftText = await left.text();
  const leftView = JSON.parse(leftText);
  const rightView = await json(right);
  const sequential = await json(await handler(makeRequest()));

  expect(left.status).toBe(200);
  expect(leftView).toEqual(rightView);
  expect(sequential).toEqual(leftView);
  expect(leftView.turn).toBe(1);
  expect(leftView.ending).toBeUndefined();
  expect(leftView.scene.id).toBe("ancestral_hall");
  expect(new URL(leftView.confirmedMap.image, "http://test").pathname).toBe(
    "/api/story/assets/village-map.svg",
  );
  expect(leftView.narrative).toEqual([
    "你推开祠堂木门，村长紧跟进来，长明灯将两人的影子拉得很长。",
  ]);
  expect(leftText).not.toContain('"events"');
  expect(
    db.query<{ turn: number }, []>("SELECT turn FROM runs").get(),
  ).toEqual({ turn: 1 });
  expect(tableCount(db, "turn_requests")).toBe(1);
});

test("story images come only from the latest committed turn", async () => {
  const root = copiedFixture();
  editJson(root, "story/beats/opening.json", (beat) => {
    beat.image = "assets/truth-revealed.svg";
  });
  const { handler } = await fixture(root);
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  expect(initial.storyImages).toBeUndefined();

  const illustrated = await json(
    await handler(
      turn(installationId, initial.runId, crypto.randomUUID(), {
        type: "move",
        to: "ancestral_hall",
      }),
    ),
  );
  expect(illustrated.storyImages).toHaveLength(1);
  expect(
    new URL(illustrated.storyImages[0].image, "http://test").pathname,
  ).toBe("/api/story/assets/truth-revealed.svg");
  expect(illustrated.storyImages.map(({ alt }: { alt: string }) => ({ alt }))).toEqual([
    {
      alt: "你推开祠堂木门，村长紧跟进来，长明灯将两人的影子拉得很长。",
    },
  ]);
  expect(JSON.stringify(illustrated)).not.toContain('"eventId"');

  const next = await json(
    await handler(
      turn(
        installationId,
        initial.runId,
        crypto.randomUUID(),
        { type: "wait" },
        { expectedTurn: 1 },
      ),
    ),
  );
  expect(next.turn).toBe(2);
  expect(next.storyImages).toBeUndefined();
  expect(JSON.stringify(next)).not.toContain("truth-revealed.svg");
});

test("a GET projection conflicts when the same run advances before its view returns", async () => {
  const { db, story, handler } = await fixture();
  const installation = crypto.randomUUID();
  const gameRequest = () =>
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installation },
    });
  const initial = await json(await handler(gameRequest()));
  const delayed = delayNextLocation(story);
  const staleResponse = handler(gameRequest());
  await delayed.entered;

  const advanced = await handler(
    turn(installation, initial.runId, crypto.randomUUID(), { type: "wait" }),
  );
  expect(advanced.status).toBe(200);
  expect(loadCurrentRun(db)).toEqual({ id: initial.runId, turn: 1 });
  delayed.release();

  const stale = await staleResponse;
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ error: "RUN_MISMATCH" });
});

test("a turn projection conflicts when the same run advances again before its view returns", async () => {
  const { db, story, handler } = await fixture();
  const installation = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const delayed = delayNextLocation(
    story,
    () => loadCurrentRun(db).turn === 1,
  );
  const first = handler(
    turn(installation, initial.runId, crypto.randomUUID(), { type: "wait" }),
  );
  await delayed.entered;

  const second = await handler(
    turn(
      installation,
      initial.runId,
      crypto.randomUUID(),
      { type: "wait" },
      { expectedTurn: 1 },
    ),
  );
  expect(second.status).toBe(200);
  expect(loadCurrentRun(db)).toEqual({ id: initial.runId, turn: 2 });
  delayed.release();

  const stale = await first;
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ error: "RUN_MISMATCH" });
});

test("a committed turn projection conflicts when restart replaces its run before the view returns", async () => {
  const { db, story, handler } = await fixture();
  const installation = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const delayed = delayNextLocation(
    story,
    () => loadCurrentRun(db).turn === 1,
  );
  const turning = handler(
    turn(installation, initial.runId, crypto.randomUUID(), { type: "wait" }),
  );
  await delayed.entered;

  const restarted = await json(
    await handler(
      restartRequest(installation, {
        mode: "current",
        expectedRunId: initial.runId,
      }),
    ),
  );
  expect(restarted.runId).not.toBe(initial.runId);
  delayed.release();

  const stale = await turning;
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ error: "RUN_MISMATCH" });
  expect(loadCurrentRun(db)).toEqual({ id: restarted.runId, turn: 0 });
});

test("a restart projection conflicts when its replacement run advances before the view returns", async () => {
  const { db, story, handler } = await fixture();
  const installation = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const delayed = delayNextLocation(
    story,
    () => loadCurrentRun(db).id !== initial.runId,
  );
  const restarting = handler(
    restartRequest(installation, {
      mode: "current",
      expectedRunId: initial.runId,
    }),
  );
  await delayed.entered;
  const replacement = loadCurrentRun(db);
  expect(replacement.turn).toBe(0);

  const advanced = await handler(
    turn(installation, replacement.id, crypto.randomUUID(), { type: "wait" }),
  );
  expect(advanced.status).toBe(200);
  expect(loadCurrentRun(db)).toEqual({ id: replacement.id, turn: 1 });
  delayed.release();

  const stale = await restarting;
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ error: "RUN_MISMATCH" });
});

test("the first of two concurrent restarts cannot return its deleted replacement", async () => {
  const { db, story, handler } = await fixture();
  const installation = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const delayed = delayNextLocation(
    story,
    () => loadCurrentRun(db).id !== initial.runId,
  );
  const firstRestart = handler(
    restartRequest(installation, {
      mode: "current",
      expectedRunId: initial.runId,
    }),
  );
  await delayed.entered;
  const firstReplacement = loadCurrentRun(db);

  const secondRestart = await json(
    await handler(
      restartRequest(installation, {
        mode: "current",
        expectedRunId: firstReplacement.id,
      }),
    ),
  );
  expect(secondRestart.runId).not.toBe(firstReplacement.id);
  delayed.release();

  const stale = await firstRestart;
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ error: "RUN_MISMATCH" });
  expect(loadCurrentRun(db)).toEqual({ id: secondRestart.runId, turn: 0 });
});

test("a run deleted while its model is pending becomes a public conflict", async () => {
  let enterModel!: () => void;
  let releaseModel!: () => void;
  let firstModel = true;
  const entered = new Promise<void>((resolve) => {
    enterModel = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseModel = resolve;
  });
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    if (firstModel) {
      firstModel = false;
      enterModel();
      await gate;
    }
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model);
  const installation = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installation },
      }),
    ),
  );
  const pending = handler(
    turn(installation, initial.runId, crypto.randomUUID(), {
      type: "talk",
      characterId: "chief",
      text: "别关门",
    }),
  );
  await entered;

  const restarted = await json(
    await handler(
      restartRequest(installation, {
        mode: "current",
        expectedRunId: initial.runId,
      }),
    ),
  );
  expect(restarted.runId).not.toBe(initial.runId);
  releaseModel();

  const stale = await pending;
  expect(stale.status).toBe(409);
  expect(await json(stale)).toEqual({ error: "RUN_MISMATCH" });
  expect(loadCurrentRun(db)).toEqual({ id: restarted.runId, turn: 0 });
});

test("incomplete stored turn JSON fails closed without leaking its narrative", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const committed = await handler(
    turn(installationId, initial.runId, crypto.randomUUID(), { type: "wait" }),
  );
  expect(committed.status).toBe(200);
  db.query("UPDATE turn_requests SET result_json = ?").run(
    JSON.stringify({ narrative: ["CORRUPT_SECRET"] }),
  );

  const response = await handler(
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installationId },
    }),
  );
  const text = await response.text();
  expect(response.status).toBe(500);
  expect(JSON.parse(text)).toEqual({ error: "INTERNAL_ERROR" });
  expect(text).not.toContain("CORRUPT_SECRET");
});

test("stored turn result must match the authoritative run turn", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const committed = await handler(
    turn(installationId, initial.runId, crypto.randomUUID(), { type: "wait" }),
  );
  expect(committed.status).toBe(200);
  const row = db
    .query<{ result_json: string }, []>(
      "SELECT result_json FROM turn_requests",
    )
    .get()!;
  const wrongTurn = JSON.parse(row.result_json);
  wrongTurn.turn += 1;
  wrongTurn.narrative = ["WRONG_TURN_SECRET"];
  db.query("UPDATE turn_requests SET result_json = ?").run(
    JSON.stringify(wrongTurn),
  );

  const response = await handler(
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installationId },
    }),
  );
  const text = await response.text();
  expect(response.status).toBe(500);
  expect(JSON.parse(text)).toEqual({ error: "INTERNAL_ERROR" });
  expect(text).not.toContain("WRONG_TURN_SECRET");
});

test("model failure leaves the prior game view authoritative and hides provider details", async () => {
  const { db, handler } = await fixture("stories/fixture", async () => {
    throw new Error("MODEL_REQUEST_FAILED: provider secret");
  });
  const installationId = crypto.randomUUID();
  const gameRequest = () =>
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installationId },
    });
  const before = await json(await handler(gameRequest()));
  const failed = await handler(
    turn(installationId, before.runId, crypto.randomUUID(), { type: "wait" }),
  );
  const failedText = await failed.text();
  const after = await json(await handler(gameRequest()));

  expect(failed.status).toBe(502);
  expect(JSON.parse(failedText)).toEqual({ error: "MODEL_FAILURE" });
  expect(failedText).not.toContain("provider secret");
  expect(after).toEqual(before);
  expect(db.query<{ turn: number }, []>("SELECT turn FROM runs").get()).toEqual({
    turn: 0,
  });
  expect(tableCount(db, "turn_requests")).toBe(0);
});

test("restart accepts only authority JSON, replaces all server game state, and accepts no notebook data", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const oldView = await json(
    await handler(
      turn(installationId, initial.runId, crypto.randomUUID(), { type: "wait" }),
    ),
  );
  const rejected = await handler(
    new Request("http://test/api/game/restart", {
      method: "POST",
      headers: headers(installationId),
      body: JSON.stringify({ notebook: "keep me" }),
    }),
  );
  expect(rejected.status).toBe(400);
  expect(await json(rejected)).toEqual({ error: "INVALID_REQUEST" });
  expect(db.query<{ turn: number }, []>("SELECT turn FROM runs").get()).toEqual({
    turn: 1,
  });

  const restartedResponse = await handler(
    restartRequest(installationId, {
      mode: "current",
      expectedRunId: oldView.runId,
    }),
  );
  const restartedText = await restartedResponse.text();
  const restarted = JSON.parse(restartedText);
  expect(restartedResponse.status).toBe(200);
  expect(restarted.runId).not.toBe(oldView.runId);
  expect(restarted.turn).toBe(0);
  expect(restarted.narrative).toEqual([]);
  expect(restartedText).not.toContain("notebook");
  expect(tableCount(db, "runs")).toBe(1);
  expect(tableCount(db, "turn_requests")).toBe(0);
  expect(tableCount(db, "memories")).toBe(0);
  expect(
    (await handler(new Request("http://test/api/notebook"))).status,
  ).toBe(404);
});

test("a delayed envelope from before restart cannot advance the replacement run", async () => {
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model);
  const installationId = crypto.randomUUID();
  const oldView = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const delayed = new Request("http://test/api/game/turn", {
    method: "POST",
    headers: headers(installationId),
    body: JSON.stringify({
      runId: oldView.runId,
      requestId: crypto.randomUUID(),
      expectedTurn: oldView.turn,
      action: { type: "wait" },
    }),
  });
  const restarted = await json(
    await handler(
      restartRequest(installationId, {
        mode: "current",
        expectedRunId: oldView.runId,
      }),
    ),
  );

  const response = await handler(delayed);
  expect(response.status).toBe(409);
  expect(await json(response)).toEqual({ error: "RUN_MISMATCH" });
  expect(restarted.runId).not.toBe(oldView.runId);
  expect(loadCurrentRun(db)).toEqual({ id: restarted.runId, turn: 0 });
  expect(tableCount(db, "turn_requests")).toBe(0);
  expect(modelCalls).toBe(0);
});

test("a new request after the ending is rejected as a conflict without calling the model", async () => {
  let modelCalls = 0;
  const model: JsonModel = async <T>(request: ModelRequest<T>) => {
    modelCalls += 1;
    return scriptedModel(request);
  };
  const { db, handler } = await fixture("stories/fixture", model);
  const installationId = crypto.randomUUID();
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  db.query("UPDATE runs SET ending_id = ? WHERE id = ?").run(
    "truth",
    view.runId,
  );

  const response = await handler(
    turn(installationId, view.runId, crypto.randomUUID(), { type: "wait" }),
  );

  expect(response.status).toBe(409);
  expect(await json(response)).toEqual({ error: "GAME_ALREADY_ENDED" });
  expect(loadCurrentRun(db)).toEqual({ id: view.runId, turn: 0 });
  expect(tableCount(db, "turn_requests")).toBe(0);
  expect(modelCalls).toBe(0);
});

test("hidden co-located characters stay lazy and cannot be guessed as action targets", async () => {
  const root = copiedFixture();
  editJson(root, "characters/index.json", (index) => {
    index.characters.push({
      id: "hidden_witness",
      file: "characters/hidden_witness.json",
      initialLocationId: "village_gate",
    });
  });
  writeFileSync(
    join(root, "characters/hidden_witness.json"),
    JSON.stringify({
      id: "hidden_witness",
      name: "藏起来的人",
      profile: "secret profile",
      goals: ["stay hidden"],
      abilities: [],
      relationships: [],
      initialLocationId: "village_gate",
      initialMemories: [],
    }),
  );
  const { story, handler } = await fixture(root);
  const installationId = crypto.randomUUID();
  const viewText = await (
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    )
  ).text();
  const view = JSON.parse(viewText);
  expect(viewText).not.toContain("hidden_witness");
  expect(viewText).not.toContain("藏起来的人");
  expect(story.readTrace()).not.toContain("characters/hidden_witness.json");

  for (const action of [
    { type: "talk", characterId: "hidden_witness", text: "hello" },
    { type: "inspect", targetId: "hidden_witness" },
  ]) {
    const response = await handler(
      turn(installationId, view.runId, crypto.randomUUID(), action),
    );
    expect(response.status).toBe(422);
  }
  expect(story.readTrace()).not.toContain("characters/hidden_witness.json");
});

test("item projection exposes only public legal affordances and accessible authored use targets", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.initialItemHolders = [
      { itemId: "key", holder: { type: "player", id: "player" } },
      {
        itemId: "stone",
        holder: { type: "location", id: "village_gate" },
      },
      {
        itemId: "hidden",
        holder: { type: "character", id: "chief" },
      },
      {
        itemId: "remote",
        holder: { type: "location", id: "ancestral_hall" },
      },
    ];
  });
  editJson(root, "world/village_gate.json", (location) => {
    location.itemIds = ["stone"];
  });
  editJson(root, "world/ancestral_hall.json", (location) => {
    location.itemIds = ["remote"];
  });
  writeFileSync(
    join(root, "items.json"),
    JSON.stringify([
      {
        id: "key",
        name: "钥匙",
        description: "旧钥匙",
        initialHolder: { type: "player", id: "player" },
        actions: ["inspect", "drop", "use"],
        useTargets: ["lin_qiu", "stone", "hidden", "ancestral_hall"],
      },
      {
        id: "stone",
        name: "石头",
        description: "普通石头",
        initialHolder: { type: "location", id: "village_gate" },
        actions: ["inspect", "take"],
      },
      {
        id: "hidden",
        name: "暗格",
        description: "不该被看见",
        initialHolder: { type: "character", id: "chief" },
        actions: ["inspect", "take"],
      },
      {
        id: "remote",
        name: "远处物品",
        description: "不在这里",
        initialHolder: { type: "location", id: "ancestral_hall" },
        actions: ["inspect", "take"],
      },
    ]),
  );
  const { handler } = await fixture(root);
  const installationId = crypto.randomUUID();
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  expect(view.visibleItems).toEqual([
    { id: "stone", name: "石头", actions: ["inspect", "take"] },
  ]);
  expect(view.inventory).toEqual([
    {
      id: "key",
      name: "钥匙",
      actions: ["inspect", "drop", "use"],
      useTargets: [
        { id: "lin_qiu", name: "林秋" },
        { id: "stone", name: "石头" },
      ],
    },
  ]);
  expect(JSON.stringify(view)).not.toContain("hidden");
  expect(JSON.stringify(view)).not.toContain("remote");
  expect(
    (
      await handler(
        turn(installationId, view.runId, crypto.randomUUID(), {
          type: "use",
          itemId: "key",
          targetId: "hidden",
        }),
      )
    ).status,
  ).toBe(422);
  expect(
    (
      await handler(
        turn(installationId, view.runId, crypto.randomUUID(), {
          type: "use",
          itemId: "key",
          targetId: "ancestral_hall",
        }),
      )
    ).status,
  ).toBe(422);
  expect(
    (
      await handler(
        turn(installationId, view.runId, crypto.randomUUID(), {
          type: "use",
          itemId: "key",
          targetId: "lin_qiu",
        }),
      )
    ).status,
  ).toBe(200);
});

test("phone content loads only from the current run's read-only projection", async () => {
  const { db, story, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const { value: gameResponse, reads: gameReads } = await story.captureReads(
    () =>
      handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installationId },
        }),
      ),
  );
  const first = await json(gameResponse);
  expect(first.phone).toBe(true);
  expect(gameReads.filter((path) => path.startsWith("phone/"))).toEqual([]);

  const { value: phoneResponse, reads: phoneReads } =
    await story.captureReads(() =>
      handler(
        new Request(
          `http://test/api/game/phone?runId=${encodeURIComponent(first.runId)}`,
          { headers: { "x-installation-id": installationId } },
        ),
      ),
    );
  expect(phoneResponse.status).toBe(200);
  expect(await json(phoneResponse)).toEqual({
    runId: first.runId,
    contacts: [
      {
        id: "lin_qiu",
        name: "林秋",
        actions: ["call", "message"],
      },
    ],
    browser: true,
    discoveredPages: [],
    history: [],
  });
  expect(phoneReads).toEqual(["phone/index.json"]);
  expect(loadCurrentRun(db).turn).toBe(0);

  const searched = await json(
    await handler(
      turn(installationId, first.runId, crypto.randomUUID(), {
        type: "phone.search",
        query: "祠堂",
      }),
    ),
  );
  expect(searched.phone).toBe(true);
  expect(story.readTrace()).not.toContain(
    "phone/pages/missing_person.json",
  );

  const { value: discoveredResponse, reads: discoveredReads } =
    await story.captureReads(() =>
      handler(
        new Request(
          `http://test/api/game/phone?runId=${encodeURIComponent(first.runId)}`,
          { headers: { "x-installation-id": installationId } },
        ),
      ),
    );
  expect(discoveredResponse.status).toBe(200);
  expect((await json(discoveredResponse)).discoveredPages).toEqual([
    {
      id: "missing_person",
      title: "失踪人口档案",
      snippet: "一份没有结案的旧档案。",
      body: "档案记载，失踪者最后一次被看见是在祠堂附近。",
    },
  ]);
  expect(discoveredReads).toEqual(["phone/pages/missing_person.json"]);
  expect(loadCurrentRun(db).turn).toBe(1);
});

test("phone history is strict, private, retained, read-only, and restart-scoped", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const first: TurnResult = {
    turn: 1,
    narrative: ["PRIVATE_NARRATIVE"],
    events: [
      {
        id: "before-root",
        type: "character.spoke",
        actorId: "lin_qiu",
        text: "BEFORE_ROOT_SECRET",
        channel: "phone.message",
      },
      {
        id: "PRIVATE_EVENT_ID",
        type: "phone.used",
        actorId: "player",
        action: "message",
        target: "lin_qiu",
        text: "<b>调查消息</b>",
      },
      {
        id: "reply",
        type: "character.spoke",
        actorId: "lin_qiu",
        text: "<img src=x onerror=alert(1)>",
        channel: "phone.message",
      },
      {
        id: "wrong-channel",
        type: "character.spoke",
        actorId: "lin_qiu",
        text: "WRONG_CHANNEL_SECRET",
        channel: "phone.call",
      },
      {
        id: "local",
        type: "character.spoke",
        actorId: "lin_qiu",
        text: "LOCAL_SECRET",
        channel: "local",
      },
      {
        id: "other",
        type: "character.spoke",
        actorId: "chief",
        text: "OTHER_NPC_SECRET",
        channel: "phone.message",
      },
      {
        id: "position",
        type: "character.moved",
        actorId: "chief",
        from: "PRIVATE_POSITION_A",
        to: "PRIVATE_POSITION_B",
      },
    ],
  };
  commitTurn(db, initial.runId, "PRIVATE_REQUEST_ID", 0, first);
  commitTurn(db, initial.runId, "later", 1, {
    turn: 2,
    narrative: ["LATER_PRIVATE_NARRATIVE"],
    events: [
      {
        id: "unknown-call",
        type: "phone.used",
        actorId: "player",
        action: "call",
        target: "chief",
      },
      {
        id: "unknown-reply",
        type: "character.spoke",
        actorId: "chief",
        text: "UNKNOWN_CONTACT_SECRET",
        channel: "phone.call",
      },
    ],
  });

  const phoneUrl = `http://test/api/game/phone?runId=${initial.runId}`;
  const before = loadCurrentRun(db);
  const response = await handler(
    new Request(phoneUrl, {
      headers: { "x-installation-id": installationId },
    }),
  );
  const text = await response.text();
  const phone = JSON.parse(text);
  expect(response.status).toBe(200);
  expect(phone.history).toEqual([
    {
      turn: 1,
      contactId: "lin_qiu",
      action: "message",
      text: "<b>调查消息</b>",
      reply: "<img src=x onerror=alert(1)>",
    },
  ]);
  expect(loadCurrentRun(db)).toEqual(before);
  for (const secret of [
    "PRIVATE_NARRATIVE",
    "PRIVATE_EVENT_ID",
    "PRIVATE_REQUEST_ID",
    "BEFORE_ROOT_SECRET",
    "WRONG_CHANNEL_SECRET",
    "LOCAL_SECRET",
    "OTHER_NPC_SECRET",
    "PRIVATE_POSITION_A",
    "PRIVATE_POSITION_B",
    "UNKNOWN_CONTACT_SECRET",
  ]) {
    expect(text).not.toContain(secret);
  }

  const restarted = await json(
    await handler(
      restartRequest(installationId, {
        mode: "current",
        expectedRunId: initial.runId,
      }),
    ),
  );
  const restartedPhone = await json(
    await handler(
      new Request(
        `http://test/api/game/phone?runId=${restarted.runId}`,
        { headers: { "x-installation-id": installationId } },
      ),
    ),
  );
  expect(restartedPhone.history).toEqual([]);
  expect(loadCurrentRun(db).turn).toBe(0);

  const disabledRoot = copiedFixture();
  editJson(disabledRoot, "phone/index.json", (index) => {
    index.history = false;
  });
  const disabled = await fixture(disabledRoot);
  const disabledInstallation = crypto.randomUUID();
  const disabledGame = await json(
    await disabled.handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": disabledInstallation },
      }),
    ),
  );
  const disabledPhone = await json(
    await disabled.handler(
      new Request(
        `http://test/api/game/phone?runId=${disabledGame.runId}`,
        { headers: { "x-installation-id": disabledInstallation } },
      ),
    ),
  );
  expect(disabledPhone.history).toBeUndefined();
});

test("phone history never reuses one reply across consecutive actions", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  commitTurn(db, initial.runId, "two-calls", 0, {
    turn: 1,
    narrative: [],
    events: [
      {
        id: "call-1",
        type: "phone.used",
        actorId: "player",
        action: "call",
        target: "lin_qiu",
      },
      {
        id: "call-2",
        type: "phone.used",
        actorId: "player",
        action: "call",
        target: "lin_qiu",
      },
      {
        id: "reply-2",
        type: "character.spoke",
        actorId: "lin_qiu",
        text: "ONLY_SECOND_REPLY",
        channel: "phone.call",
      },
    ],
  });

  const phone = await json(
    await handler(
      new Request(`http://test/api/game/phone?runId=${initial.runId}`, {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  expect(phone.history).toEqual([
    {
      turn: 1,
      contactId: "lin_qiu",
      action: "call",
    },
    {
      turn: 1,
      contactId: "lin_qiu",
      action: "call",
      reply: "ONLY_SECOND_REPLY",
    },
  ]);
});

test("phone projection rejects stale success and error results after any run identity change", async () => {
  {
    const { story, handler } = await fixture();
    const installationId = crypto.randomUUID();
    const initial = await json(
      await handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installationId },
        }),
      ),
    );
    const delayed = delayNextPhoneIndex(story);
    const pending = handler(
      new Request(`http://test/api/game/phone?runId=${initial.runId}`, {
        headers: { "x-installation-id": installationId },
      }),
    );
    await delayed.entered;
    expect(
      (
        await handler(
          turn(installationId, initial.runId, crypto.randomUUID(), {
            type: "wait",
          }),
        )
      ).status,
    ).toBe(200);
    delayed.release();
    expect((await pending).status).toBe(409);
  }

  {
    const { story, handler } = await fixture();
    const installationId = crypto.randomUUID();
    const initial = await json(
      await handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installationId },
        }),
      ),
    );
    const delayed = delayNextPhoneIndex(story, new Error("PHONE_INDEX_FAILED"));
    const pending = handler(
      new Request(`http://test/api/game/phone?runId=${initial.runId}`, {
        headers: { "x-installation-id": installationId },
      }),
    );
    await delayed.entered;
    await handler(
      restartRequest(installationId, {
        mode: "current",
        expectedRunId: initial.runId,
      }),
    );
    delayed.release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "RUN_MISMATCH" });
  }

  {
    const { db, story, handler } = await fixture();
    const installationId = crypto.randomUUID();
    const initial = await json(
      await handler(
        new Request("http://test/api/game", {
          headers: { "x-installation-id": installationId },
        }),
      ),
    );
    const delayed = delayNextPhoneIndex(story);
    const pending = handler(
      new Request(`http://test/api/game/phone?runId=${initial.runId}`, {
        headers: { "x-installation-id": installationId },
      }),
    );
    await delayed.entered;
    db.query("UPDATE runs SET story_version = 'changed' WHERE id = ?").run(
      initial.runId,
    );
    delayed.release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "RUN_MISMATCH" });
  }
});

test("phone projection rejects stale, malformed, unauthenticated, and disabled requests", async () => {
  const enabled = await fixture();
  const installationId = crypto.randomUUID();
  const first = await json(
    await enabled.handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const restarted = await json(
    await enabled.handler(
      restartRequest(installationId, {
        mode: "current",
        expectedRunId: first.runId,
      }),
    ),
  );

  for (const [url, requestHeaders, error] of [
    [
      `http://test/api/game/phone?runId=${first.runId}`,
      { "x-installation-id": installationId },
      "RUN_MISMATCH",
    ],
    [
      "http://test/api/game/phone",
      { "x-installation-id": installationId },
      "INVALID_REQUEST",
    ],
    [
      `http://test/api/game/phone?runId=${restarted.runId}`,
      {},
      "MISSING_INSTALLATION_ID",
    ],
  ] as const) {
    const response = await enabled.handler(
      new Request(url, { headers: requestHeaders }),
    );
    expect(response.status).toBe(error === "RUN_MISMATCH" ? 409 : 400);
    expect(await json(response)).toEqual({ error });
  }

  const disabledRoot = copiedFixture();
  editJson(disabledRoot, "manifest.json", (manifest) => {
    manifest.capabilities.phone = { enabled: false };
  });
  const disabled = await fixture(disabledRoot);
  const { value: disabledGame, reads } = await disabled.story.captureReads(() =>
    disabled.handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const disabledView = await json(disabledGame);
  expect(disabledView.phone).toBeUndefined();
  expect(reads.filter((path) => path.startsWith("phone/"))).toEqual([]);
  const disabledPhone = await disabled.handler(
    new Request(
      `http://test/api/game/phone?runId=${disabledView.runId}`,
      {
        headers: { "x-installation-id": installationId },
      },
    ),
  );
  expect(disabledPhone.status).toBe(422);
  expect(await json(disabledPhone)).toEqual({ error: "PHONE_UNAVAILABLE" });
  expect(
    disabled.story
      .readTrace()
      .filter((path) => path.startsWith("phone/")),
  ).toEqual([]);

  const wrongMethod = await enabled.handler(
    new Request(
      `http://test/api/game/phone?runId=${restarted.runId}`,
      {
        method: "POST",
        headers: { "x-installation-id": installationId },
      },
    ),
  );
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get("allow")).toBe("GET");
});

test("phone projection rejects a run from another story ID or version before reading phone chunks", async () => {
  const db = openDatabase(":memory:");
  const original = await StoryRepository.open("stories/fixture");
  const installationId = crypto.randomUUID();
  const originalHandler = createHandler({
    db,
    story: original,
    model: scriptedModel,
  });
  const run = await json(
    await originalHandler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  for (const edit of [
    (manifest: any) => {
      manifest.id = "another_story";
    },
    (manifest: any) => {
      manifest.version = "another_version";
    },
  ]) {
    const root = copiedFixture();
    editJson(root, "manifest.json", edit);
    const story = await StoryRepository.open(root);
    const handler = createHandler({ db, story, model: scriptedModel });
    const { value: response, reads } = await story.captureReads(() =>
      handler(
        new Request(`http://test/api/game/phone?runId=${run.runId}`, {
          headers: { "x-installation-id": installationId },
        }),
      ),
    );

    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "STORY_MISMATCH" });
    expect(reads.filter((path) => path.startsWith("phone/"))).toEqual([]);
  }
});

test("asset route serves only allowlisted assets and normalizes every failure to 404", async () => {
  const root = copiedFixture();
  editJson(root, "manifest.json", (manifest) => {
    manifest.assets.push("assets/missing.svg");
  });
  editJson(root, "world/village_gate.json", (location) => {
    location.image = "assets/village-gate.svg";
  });
  const { handler } = await fixture(root);
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": crypto.randomUUID() },
      }),
    ),
  );
  expect(new URL(view.scene.image, "http://test").pathname).toBe(
    "/api/story/assets/village-gate.svg",
  );
  const asset = await handler(
    new Request(new URL(view.scene.image, "http://test")),
  );
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-type")).toContain("image/svg+xml");
  expect(await asset.text()).toContain("<svg");

  for (const path of [
    "%2e%2e%2fmanifest.json",
    "%252e%252e%252fmanifest.json",
    "%2Fetc%2Fpasswd",
    "not-listed.svg",
    "missing.svg",
    "manifest.json",
  ]) {
    const response = await handler(
      new Request(`http://test/api/story/assets/${path}`),
    );
    const text = await response.text();
    expect(response.status).toBe(404);
    expect(text).not.toContain(root);
    expect(text).not.toContain("INVALID_ASSET_PATH");
  }
});

test("asset route hides an allowlisted file behind an external assets symlink", async () => {
  const root = copiedFixture();
  const externalAssets = join(
    mkdtempSync(join(tmpdir(), "ghost-api-external-assets-")),
    "assets",
  );
  cpSync(join(root, "assets"), externalAssets, { recursive: true });
  rmSync(join(root, "assets"), { recursive: true });
  symlinkSync(externalAssets, join(root, "assets"), "dir");
  const { handler } = await fixture(root);
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": crypto.randomUUID() },
      }),
    ),
  );
  const response = await handler(
    new Request(new URL(view.scene.image, "http://test")),
  );
  const text = await response.text();
  expect(response.status).toBe(404);
  expect(JSON.parse(text)).toEqual({ error: "NOT_FOUND" });
  expect(text).not.toContain(root);
  expect(text).not.toContain(externalAssets);
});

test("asset response keeps validated bytes when assets retarget before body consumption", async () => {
  const root = copiedFixture();
  const externalAssets = join(
    mkdtempSync(join(tmpdir(), "ghost-api-frozen-assets-")),
    "assets",
  );
  cpSync(join(root, "assets"), externalAssets, { recursive: true });
  writeFileSync(
    join(externalAssets, "village-gate.svg"),
    "<svg>external-after-response</svg>",
  );
  const { handler } = await fixture(root);
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": crypto.randomUUID() },
      }),
    ),
  );
  const response = await handler(
    new Request(new URL(view.scene.image, "http://test")),
  );

  rmSync(join(root, "assets"), { recursive: true });
  symlinkSync(externalAssets, join(root, "assets"), "dir");

  const text = await response.text();
  expect(response.status).toBe(200);
  expect(text).toContain("雾村村口");
  expect(text).not.toContain("external-after-response");
});

test("only signed run-scoped projected asset capabilities can read authored bytes", async () => {
  const root = copiedFixture();
  editJson(root, "story/beats/opening.json", (beat) => {
    beat.image = "assets/truth-revealed.svg";
  });
  const { db, handler, story } = await fixture(root);
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );

  for (const guessed of ["village-map.svg", "truth-revealed.svg"]) {
    const attempt = await story.captureReads(() =>
      handler(new Request(`http://test/api/story/assets/${guessed}`)),
    );
    expect(attempt.value.status).toBe(404);
    expect(await json(attempt.value)).toEqual({ error: "NOT_FOUND" });
    expect(attempt.reads.filter((path) => path.startsWith("assets/"))).toEqual(
      [],
    );
  }

  const initialUrls = [
    initial.scene.image,
    initial.presentCharacters.find(({ id }: { id: string }) => id === "chief")
      ?.image,
  ];
  for (const projected of initialUrls) {
    expect(projected).toBeString();
    const url = new URL(projected, "http://test");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "runId",
      "signature",
      "storyId",
      "storyVersion",
      "turn",
    ]);
    expect((await handler(new Request(url))).status).toBe(200);
  }
  const otherHandler = createHandler({ db, story, model: scriptedModel });
  expect(
    (
      await otherHandler(
        new Request(new URL(initial.scene.image, "http://test")),
      )
    ).status,
  ).toBe(404);

  const movedResponse = await handler(
    turn(
      installationId,
      initial.runId,
      crypto.randomUUID(),
      { type: "move", to: "ancestral_hall" },
      { expectedTurn: 0 },
    ),
  );
  expect(movedResponse.status).toBe(200);
  const moved = await json(movedResponse);
  expect(
    (
      await handler(
        new Request(new URL(initial.scene.image, "http://test")),
      )
    ).status,
  ).toBe(200);
  for (const projected of [
    moved.scene.image,
    moved.confirmedMap.image,
    moved.storyImages?.[0]?.image,
  ]) {
    expect(projected).toBeString();
    expect(
      (await handler(new Request(new URL(projected, "http://test")))).status,
    ).toBe(200);
  }

  const sceneUrl = new URL(moved.scene.image, "http://test");
  const tamperedPath = new URL(sceneUrl);
  tamperedPath.pathname = "/api/story/assets/chief.svg";
  const tamperedSignature = new URL(sceneUrl);
  tamperedSignature.searchParams.set(
    "signature",
    `${tamperedSignature.searchParams.get("signature")}x`,
  );
  const missingField = new URL(sceneUrl);
  missingField.searchParams.delete("turn");
  const extraField = new URL(sceneUrl);
  extraField.searchParams.set("extra", "1");
  const duplicateField = new URL(sceneUrl);
  duplicateField.searchParams.append(
    "signature",
    duplicateField.searchParams.get("signature")!,
  );
  const malformedTurn = new URL(sceneUrl);
  malformedTurn.searchParams.set("turn", "01");
  const crossStory = new URL(sceneUrl);
  crossStory.searchParams.set("storyVersion", "other");
  for (const invalid of [
    tamperedPath,
    tamperedSignature,
    missingField,
    extraField,
    duplicateField,
    malformedTurn,
    crossStory,
  ]) {
    expect((await handler(new Request(invalid))).status).toBe(404);
  }

  const revokedUrl = initial.presentCharacters.find(
    ({ id }: { id: string }) => id === "lin_qiu",
  ).image;
  const restarted = await handler(
    new Request("http://test/api/game/restart", {
      method: "POST",
      headers: headers(installationId),
      body: JSON.stringify({
        mode: "current",
        expectedRunId: moved.runId,
      }),
    }),
  );
  expect(restarted.status).toBe(200);
  const revoked = await story.captureReads(() =>
    handler(new Request(new URL(revokedUrl, "http://test"))),
  );
  expect(revoked.value.status).toBe(404);
  expect(revoked.reads.filter((path) => path.startsWith("assets/"))).toEqual(
    [],
  );
});

test("asset capabilities reject every non-canonical base64url signature before reading assets", async () => {
  const { handler, story } = await fixture();
  const installationId = crypto.randomUUID();
  const view = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const projected = new URL(view.scene.image, "http://test");
  const signature = projected.searchParams.get("signature")!;
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const finalIndex = alphabet.indexOf(signature.at(-1)!);

  expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(finalIndex % 4).toBe(0);
  expect((await handler(new Request(projected))).status).toBe(200);

  const padBitVariant =
    `${signature.slice(0, -1)}${alphabet[finalIndex + 1]!}`;
  const variants = [
    `${signature}=`,
    `${signature}!`,
    `${signature} `,
    padBitVariant,
  ];
  expect(Buffer.from(padBitVariant, "base64url")).toEqual(
    Buffer.from(signature, "base64url"),
  );
  expect(Buffer.from(padBitVariant, "base64url").toString("base64url")).toBe(
    signature,
  );

  for (const variant of variants) {
    const invalid = new URL(projected);
    invalid.searchParams.set("signature", variant);
    const attempt = await story.captureReads(() =>
      handler(new Request(invalid)),
    );
    expect(attempt.value.status).toBe(404);
    expect(await json(attempt.value)).toEqual({ error: "NOT_FOUND" });
    expect(attempt.reads.filter((path) => path.startsWith("assets/"))).toEqual(
      [],
    );
  }
});

test("restart JSON authority rejects stale, duplicate, wrong-mode, and malformed requests", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  const restart = (body: string, contentType = "application/json") =>
    handler(
      new Request("http://test/api/game/restart", {
        method: "POST",
        headers: {
          "content-type": contentType,
          "x-installation-id": installationId,
        },
        body,
      }),
    );

  for (const [body, contentType, status] of [
    ["", "application/json", 400],
    ["{", "application/json", 400],
    [JSON.stringify({ mode: "current" }), "application/json", 400],
    [JSON.stringify({ mode: "upgrade", extra: true }), "application/json", 400],
    [JSON.stringify({ mode: "current", expectedRunId: initial.runId }), "text/plain", 415],
  ] as const) {
    expect((await restart(body, contentType)).status).toBe(status);
    expect(loadCurrentRun(db)).toEqual({ id: initial.runId, turn: 0 });
  }

  expect(
    (
      await restart(
        JSON.stringify({
          mode: "upgrade",
        }),
      )
    ).status,
  ).toBe(409);
  expect(loadCurrentRun(db)).toEqual({ id: initial.runId, turn: 0 });

  const body = JSON.stringify({
    mode: "current",
    expectedRunId: initial.runId,
  });
  const replacementResponse = await restart(body);
  expect(replacementResponse.status).toBe(200);
  const replacement = await json(replacementResponse);
  expect(replacement.runId).not.toBe(initial.runId);
  expect((await restart(body)).status).toBe(409);
  expect(loadCurrentRun(db)).toEqual({ id: replacement.runId, turn: 0 });
});

test("upgrade restart repairs only an existing configured-story mismatch", async () => {
  const { db, handler } = await fixture();
  const installationId = crypto.randomUUID();
  const initial = await json(
    await handler(
      new Request("http://test/api/game", {
        headers: { "x-installation-id": installationId },
      }),
    ),
  );
  db.query("UPDATE runs SET story_version = ? WHERE id = ?").run(
    "old-version",
    initial.runId,
  );

  const mismatched = await handler(
    new Request("http://test/api/game", {
      headers: { "x-installation-id": installationId },
    }),
  );
  expect(mismatched.status).toBe(409);
  expect(await json(mismatched)).toEqual({ error: "STORY_MISMATCH" });

  const upgradedResponse = await handler(
    restartRequest(installationId, { mode: "upgrade" }),
  );
  expect(upgradedResponse.status).toBe(200);
  const upgraded = await json(upgradedResponse);
  expect(upgraded.runId).not.toBe(initial.runId);
  expect(upgraded.story).toEqual({ id: "fixture", title: "雾村" });
  expect(loadCurrentRun(db)).toEqual({ id: upgraded.runId, turn: 0 });
});
