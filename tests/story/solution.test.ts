import { expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function solutionStory(): { root: string; solution: any } {
  const root = mkdtempSync(join(tmpdir(), "ghost-solution-"));
  cpSync("stories/fixture", root, { recursive: true });
  const indexPath = join(root, "story/index.json");
  const index = readJson(indexPath);
  const solution = readJson(join(root, index.solutionFile));
  return { root, solution };
}

async function release(root: string): Promise<{ exitCode: number; stderr: string }> {
  const child = Bun.spawn(["bun", "scripts/check-story.ts", root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  return { exitCode: await child.exited, stderr };
}

test("valid recovery traces replay the player-held evidence solution", async () => {
  const { root } = solutionStory();
  const result = await release(root);

  expect(result).toEqual({ exitCode: 0, stderr: "" });
});

test("recovery stories require a solution and non-recovery stories reject one", async () => {
  const missing = solutionStory();
  const missingIndexPath = join(missing.root, "story/index.json");
  const missingIndex = readJson(missingIndexPath);
  delete missingIndex.solutionFile;
  writeJson(missingIndexPath, missingIndex);
  const missingResult = await release(missing.root);
  expect(missingResult.exitCode).toBe(1);
  expect(missingResult.stderr).toContain(
    "MISSING_RECOVERY_ROUTE story/index.json#solutionFile",
  );

  const unused = solutionStory();
  const unusedIndexPath = join(unused.root, "story/index.json");
  const unusedIndex = readJson(unusedIndexPath);
  unusedIndex.recoveryGoals = [];
  writeJson(unusedIndexPath, unusedIndex);
  const unusedResult = await release(unused.root);
  expect(unusedResult.exitCode).toBe(1);
  expect(unusedResult.stderr).toContain(
    "INVALID_RECOVERY_ROUTE story/index.json#solutionFile",
  );
});

test("solution coverage rejects missing, duplicate, extra, and unknown routes", async () => {
  for (const [label, edit, code] of [
    ["missing", (solution: any) => solution.routes.pop(), "MISSING_RECOVERY_ROUTE"],
    [
      "duplicate",
      (solution: any) => solution.routes.push(structuredClone(solution.routes[0])),
      "INVALID_RECOVERY_ROUTE",
    ],
    [
      "unknown",
      (solution: any) =>
        solution.routes.push({
          ...structuredClone(solution.routes[0]),
          goalId: "unknown_goal",
        }),
      "INVALID_RECOVERY_ROUTE",
    ],
    [
      "extra-source",
      (solution: any) =>
        solution.routes.push({
          ...structuredClone(solution.routes[0]),
          sourceEventId: "mist_bell",
        }),
      "INVALID_RECOVERY_ROUTE",
    ],
  ] as const) {
    const story = solutionStory();
    edit(story.solution);
    writeJson(join(story.root, "story/solution.json"), story.solution);
    const result = await release(story.root);
    expect(result.exitCode, label).toBe(1);
    expect(result.stderr, label).toContain(code);
  }
});

test("solution schema rejects non-core actions and invalid uint32 seeds", async () => {
  for (const [label, edit] of [
    [
      "action",
      (solution: any) => {
        solution.routes[0].steps[0].action = {
          type: "talk",
          characterId: "chief",
          text: "skip",
        };
      },
    ],
    ["seed", (solution: any) => (solution.routes[0].seed = 0x1_0000_0000)],
    ["strict", (solution: any) => (solution.routes[0].steps[0].extra = true)],
  ] as const) {
    const story = solutionStory();
    edit(story.solution);
    writeJson(join(story.root, "story/solution.json"), story.solution);
    const result = await release(story.root);
    expect(result.exitCode, label).toBe(1);
    expect(result.stderr, label).toContain("INVALID_RECOVERY_ROUTE");
  }
});

test("replay rejects wrong expected events, source ordering, and seeded random sequence", async () => {
  for (const [label, edit] of [
    [
      "expected-event",
      (solution: any) =>
        (solution.routes[0].steps[0].expectEventIds = ["crow_shadow"]),
    ],
    [
      "source-order",
      (solution: any) =>
        (solution.routes[2].steps = structuredClone(solution.routes[1].steps)),
    ],
    ["seed", (solution: any) => (solution.routes[0].seed = 0x8000_0000)],
  ] as const) {
    const story = solutionStory();
    edit(story.solution);
    writeJson(join(story.root, "story/solution.json"), story.solution);
    const result = await release(story.root);
    expect(result.exitCode, label).toBe(1);
    expect(result.stderr, label).toContain("BROKEN_RECOVERY_ROUTE");
  }
});

test("replay rejects either missing escape convergence effect", async () => {
  for (const [route, file] of [
    [0, "resolve_power_escape.json"],
    [1, "resolve_distraction_escape.json"],
  ] as const) {
    const story = solutionStory();
    const path = join(story.root, "story/beats", file);
    const beat = readJson(path);
    beat.effects = beat.effects.filter(
      ({ id }: { id?: string }) => id !== "truth_route_active",
    );
    writeJson(path, beat);
    const result = await release(story.root);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `BROKEN_RECOVERY_ROUTE story/solution.json#routes/${route}`,
    );
  }
});

test("replay rejects a recovery source emitted after the ending in the same turn", async () => {
  const story = solutionStory();

  const itemsPath = join(story.root, "items.json");
  const items = readJson(itemsPath);
  const bindOutcome = items[0].useOutcomes[2];
  bindOutcome.effects.push({
    type: "set_flag",
    id: "truth_route_active",
    value: true,
  });
  writeJson(itemsPath, items);

  const resolvePath = join(
    story.root,
    "story/beats/resolve_power_escape.json",
  );
  const resolve = readJson(resolvePath);
  resolve.effects = resolve.effects.filter(
    ({ id }: { id?: string }) => id !== "truth_route_active",
  );
  writeJson(resolvePath, resolve);

  const indexPath = join(story.root, "story/index.json");
  const index = readJson(indexPath);
  delete index.events[0].trigger;
  writeJson(indexPath, index);

  story.solution.routes[0].steps = [
    {
      action: { type: "move", to: "ancestral_hall" },
      expectEventIds: ["opening"],
    },
    { action: { type: "take", itemId: "rope" } },
    { action: { type: "take", itemId: "evidence" } },
    {
      action: { type: "use", itemId: "rope", targetId: "chief" },
      expectEventIds: ["truth_revealed", "power_cut_escape"],
    },
  ];
  for (const route of story.solution.routes.slice(1)) {
    route.steps[2].expectEventIds = ["power_cut_escape"];
    route.steps.splice(3, 1);
  }
  writeJson(join(story.root, "story/solution.json"), story.solution);

  const result = await release(story.root);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "BROKEN_RECOVERY_ROUTE story/solution.json#routes/0/steps/3",
  );
});

test("replay requires the exact declared ending", async () => {
  const story = solutionStory();
  const indexPath = join(story.root, "story/index.json");
  const index = readJson(indexPath);
  index.beats.push({
    id: "lie_ending",
    file: "story/beats/lie_ending.json",
    phaseId: "opening",
    requiredFlags: ["lie_route"],
    requiresBeatIds: ["truth_revealed"],
  });
  index.endings.push({ id: "lie", title: "谎言", requiresBeatIds: ["lie_ending"] });
  writeJson(indexPath, index);
  writeJson(join(story.root, "story/beats/lie_ending.json"), {
    id: "lie_ending",
    conditions: [{ type: "flag", id: "lie_route", equals: true }],
    effects: [{ type: "reach_ending", endingId: "lie" }],
    narrative: ["谎言。"],
  });
  story.solution.routes[0].endingId = "lie";
  writeJson(join(story.root, "story/solution.json"), story.solution);

  const result = await release(story.root);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "BROKEN_RECOVERY_ROUTE story/solution.json#routes/0/endingId",
  );
});
