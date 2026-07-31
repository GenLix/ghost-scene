import { expect, test } from "bun:test";

import type { TurnMetrics } from "../src/runtime-harness/metrics";
import { handle } from "../src/server";

test("health route returns an ok response", async () => {
  const response = handle(new Request("http://localhost/api/health"));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

test("production metrics sink writes one parseable JSONL record", async () => {
  const metrics: TurnMetrics = {
    affectedCharacterIds: ["chief"],
    memoryIdsByCharacter: { chief: ["memory-1"] },
    retrievedMemoryIdsByCharacter: { chief: ["memory-0"] },
    storyChunksRead: ["characters/chief.json"],
    modelCalls: [
      {
        purpose: "npc",
        characterId: "chief",
        inputBytes: 123,
        durationMs: 4,
      },
    ],
    rejectedProposals: [{ source: "npc", code: "NPC_ACTION_NOT_ALLOWED" }],
    totalDurationMs: 9,
  };
  const serverUrl = new URL("../src/server.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      "bun",
      "-e",
      `import { writeTurnMetrics } from ${JSON.stringify(serverUrl)}; await writeTurnMetrics(${JSON.stringify(metrics)});`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(stdout)).toEqual(metrics);
});
