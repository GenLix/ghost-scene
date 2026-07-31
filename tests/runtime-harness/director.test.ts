import { expect, test } from "bun:test";

import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import {
  planDirectorTurn,
  type DirectorInput,
} from "../../src/runtime-harness/director";

function returning(value: unknown, requests: ModelRequest<unknown>[] = []): JsonModel {
  return async <T>(request: ModelRequest<T>) => {
    requests.push(request);
    return value as T;
  };
}

function blockedInput(overrides: Partial<DirectorInput> = {}): DirectorInput {
  return {
    protagonist: {
      id: "player",
      name: "沈砚",
      background: "受委托调查失踪案。",
      abilities: ["现场观察"],
      relationships: [
        { characterId: "chief", description: "被调查的村长。" },
      ],
    },
    trigger: "blocked_goal",
    failedRecoveryCount: 0,
    maxRecoveryAttempts: 2,
    eligibleEvents: [
      {
        id: "power_cut_escape",
        summary: "断电后尝试割绳",
        actorIds: ["culprit"],
      },
      {
        id: "accomplice_distraction",
        summary: "同伙制造声响",
        actorIds: ["culprit", "chief"],
      },
    ],
    alternateEventId: "culprit_remains_bound",
    ...overrides,
  };
}

test("Director may attempt authored escape events but must accept the alternate route after they fail", async () => {
  const first = await planDirectorTurn(
    blockedInput(),
    returning({
      eventIds: ["power_cut_escape"],
      awakenCharacterIds: ["culprit"],
      reasonCode: "blocked_goal",
    }),
  );
  expect(first.eventIds).toEqual(["power_cut_escape"]);

  let calls = 0;
  const final = await planDirectorTurn(
    blockedInput({ failedRecoveryCount: 2 }),
    async <T>() => {
      calls += 1;
      return {
        eventIds: ["power_cut_escape"],
        awakenCharacterIds: ["culprit"],
        reasonCode: "blocked_goal",
      } as T;
    },
  );
  expect(final).toEqual({
    eventIds: ["culprit_remains_bound"],
    awakenCharacterIds: [],
    reasonCode: "blocked_goal",
  });
  expect(calls).toBe(0);
});

test("none and deterministic outcomes never call the model", async () => {
  let calls = 0;
  const model: JsonModel = async <T>() => {
    calls += 1;
    return {} as T;
  };

  expect(
    await planDirectorTurn(
      blockedInput({ trigger: "none" }),
      model,
    ),
  ).toEqual({
    eventIds: [],
    awakenCharacterIds: [],
    reasonCode: "none",
  });
  expect(
    await planDirectorTurn(
      blockedInput({
        trigger: "phase_entry",
        eligibleEvents: [
          {
            id: "bell_tolls",
            summary: "祠堂钟声响起",
            actorIds: ["chief"],
          },
        ],
        alternateEventId: undefined,
      }),
      model,
    ),
  ).toEqual({
    eventIds: ["bell_tolls"],
    awakenCharacterIds: ["chief"],
    reasonCode: "phase_entry",
  });
  expect(calls).toBe(0);
});

test("Director sends only authored planning bounds and eligible event metadata", async () => {
  const requests: ModelRequest<unknown>[] = [];
  await planDirectorTurn(
    blockedInput(),
    returning(
      {
        eventIds: ["accomplice_distraction"],
        awakenCharacterIds: ["chief"],
        reasonCode: "blocked_goal",
      },
      requests,
    ),
  );

  expect(requests).toHaveLength(1);
  expect(requests[0]?.purpose).toBe("director");
  expect(Object.keys(requests[0]?.input as object)).toEqual([
    "protagonist",
    "trigger",
    "failedRecoveryCount",
    "maxRecoveryAttempts",
    "eligibleEvents",
    "alternateEventId",
  ]);
  expect(requests[0]?.input).toEqual(blockedInput());
  expect(requests[0]?.system).not.toContain("player");
  expect(requests[0]?.system).not.toContain("secret");
});

test("Director rejects invented, duplicated, mismatched, or expanded model output", async () => {
  const invalidOutputs = [
    {
      eventIds: ["invented"],
      awakenCharacterIds: [],
      reasonCode: "blocked_goal",
    },
    {
      eventIds: ["power_cut_escape", "power_cut_escape"],
      awakenCharacterIds: ["culprit"],
      reasonCode: "blocked_goal",
    },
    {
      eventIds: ["power_cut_escape"],
      awakenCharacterIds: ["culprit"],
      reasonCode: "stalled",
    },
    {
      eventIds: ["power_cut_escape"],
      awakenCharacterIds: ["chief"],
      reasonCode: "blocked_goal",
    },
    {
      eventIds: ["power_cut_escape"],
      awakenCharacterIds: ["culprit"],
      reasonCode: "blocked_goal",
      effects: [{ type: "set_flag", id: "culprit_bound", value: false }],
    },
    {
      eventIds: ["power_cut_escape"],
      awakenCharacterIds: ["culprit"],
      reasonCode: "blocked_goal",
      failedRecoveryCount: 2,
    },
    {
      eventIds: ["power_cut_escape"],
      awakenCharacterIds: ["culprit"],
      reasonCode: "blocked_goal",
      chainOfThought: "invent a rescue",
    },
  ];

  for (const output of invalidOutputs) {
    await expect(
      planDirectorTurn(blockedInput(), returning(output)),
    ).rejects.toThrow(/^MODEL_OUTPUT_INVALID$/);
  }
});

test("Director rejects invalid input counts and IDs before calling the model", async () => {
  const invalidInputs: DirectorInput[] = [
    blockedInput({ failedRecoveryCount: -1 }),
    blockedInput({ failedRecoveryCount: 0.5 }),
    blockedInput({ maxRecoveryAttempts: 0 }),
    blockedInput({
      eligibleEvents: [
        {
          id: "power_cut_escape",
          summary: "first",
          actorIds: ["culprit"],
        },
        {
          id: "power_cut_escape",
          summary: "duplicate",
          actorIds: ["culprit"],
        },
      ],
    }),
    blockedInput({
      eligibleEvents: [
        { id: "", summary: "bad id", actorIds: ["culprit"] },
      ],
    }),
    blockedInput({ alternateEventId: "power_cut_escape" }),
  ];
  let calls = 0;
  const model: JsonModel = async <T>() => {
    calls += 1;
    return {} as T;
  };

  for (const input of invalidInputs) {
    await expect(planDirectorTurn(input, model)).rejects.toThrow(
      /^DIRECTOR_INPUT_INVALID$/,
    );
  }
  expect(calls).toBe(0);
});

test("Director rejects oversized candidate and actor lists before calling the model", async () => {
  let calls = 0;
  const model: JsonModel = async <T>() => {
    calls += 1;
    return {
      eventIds: ["event_0"],
      awakenCharacterIds: [],
      reasonCode: "blocked_goal",
    } as T;
  };
  const tooManyEvents = Array.from({ length: 33 }, (_, index) => ({
    id: `event_${index}`,
    summary: `event ${index}`,
    actorIds: [],
  }));
  const tooManyActors = Array.from(
    { length: 17 },
    (_, index) => `actor_${index}`,
  );

  await expect(
    planDirectorTurn(
      blockedInput({ eligibleEvents: tooManyEvents }),
      model,
    ),
  ).rejects.toThrow(/^DIRECTOR_INPUT_INVALID$/);
  await expect(
    planDirectorTurn(
      blockedInput({
        eligibleEvents: [
          {
            id: "event_0",
            summary: "one deterministic event",
            actorIds: tooManyActors,
          },
        ],
      }),
      model,
    ),
  ).rejects.toThrow(/^DIRECTOR_INPUT_INVALID$/);
  expect(calls).toBe(0);
});
