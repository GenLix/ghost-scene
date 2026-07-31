import { isDeepStrictEqual } from "node:util";

import { z, ZodError } from "zod";

import type { JsonModel, ModelRequest } from "../src/ai/call-json";
import type { PlayerAction } from "../src/contracts";
import { runTurn } from "../src/runtime-harness/run-turn";
import { openDatabase } from "../src/store/database";
import { getOrCreateRun, loadRun } from "../src/store/runs";
import { readStoryJson } from "../src/story/read";
import { StoryRepository } from "../src/story/repository";
import { StoryEntityIdSchema } from "../src/story/schema";
import {
  validateStory,
  type Diagnostic,
} from "../src/story/validate";

const CoreActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), to: StoryEntityIdSchema }).strict(),
  z.object({ type: z.literal("wait") }).strict(),
  z.object({ type: z.literal("take"), itemId: StoryEntityIdSchema }).strict(),
  z.object({ type: z.literal("drop"), itemId: StoryEntityIdSchema }).strict(),
  z
    .object({
      type: z.literal("use"),
      itemId: StoryEntityIdSchema,
      targetId: StoryEntityIdSchema.optional(),
    })
    .strict(),
]);

const SolutionStepSchema = z
  .object({
    action: CoreActionSchema,
    directorEventIds: z.array(StoryEntityIdSchema).optional(),
    expectEventIds: z.array(StoryEntityIdSchema).default([]),
  })
  .strict();

const SolutionSchema = z
  .object({
    routes: z.array(
      z
        .object({
          goalId: StoryEntityIdSchema,
          sourceEventId: StoryEntityIdSchema,
          endingId: StoryEntityIdSchema,
          seed: z.number().int().min(0).max(0xffff_ffff),
          steps: z.array(SolutionStepSchema).min(1).max(256),
        })
        .strict(),
    ),
  })
  .strict();

type Solution = z.infer<typeof SolutionSchema>;
type SolutionStep = Solution["routes"][number]["steps"][number];

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sorted(diagnostics: Diagnostic[]): Diagnostic[] {
  return diagnostics.sort(
    (left, right) =>
      compareText(left.code, right.code) ||
      compareText(left.path, right.path) ||
      compareText(left.message, right.message),
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof ZodError) return "solution file violates schema";
  const code =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  if (code === "ENOENT") return "solution file does not exist";
  return error instanceof Error ? error.message : "solution replay failed";
}

function routeKey(goalId: string, sourceEventId: string): string {
  return `${goalId}\0${sourceEventId}`;
}

function validateCoverage(
  story: StoryRepository,
  solutionFile: string,
  solution: Solution,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const expected = new Map<string, { goalId: string; sourceEventId: string }>();
  for (const goal of story.storyIndex.recoveryGoals) {
    for (const sourceEventId of [
      ...goal.recoveryEventIds,
      goal.alternateEventId,
    ]) {
      expected.set(routeKey(goal.goalId, sourceEventId), {
        goalId: goal.goalId,
        sourceEventId,
      });
    }
  }
  const claimed = new Set<string>();
  solution.routes.forEach((route, index) => {
    const path = `${solutionFile}#routes/${index}`;
    const goal = story.storyIndex.recoveryGoals.find(
      ({ goalId }) => goalId === route.goalId,
    );
    if (!goal) {
      diagnostics.push({
        code: "INVALID_RECOVERY_ROUTE",
        path: `${path}/goalId`,
        message: `unknown recovery goal ${route.goalId}`,
      });
      return;
    }
    if (
      ![...goal.recoveryEventIds, goal.alternateEventId].includes(
        route.sourceEventId,
      )
    ) {
      diagnostics.push({
        code: "INVALID_RECOVERY_ROUTE",
        path: `${path}/sourceEventId`,
        message: `event ${route.sourceEventId} is not a source for goal ${route.goalId}`,
      });
      return;
    }
    if (!story.storyIndex.endings.some(({ id }) => id === route.endingId)) {
      diagnostics.push({
        code: "INVALID_RECOVERY_ROUTE",
        path: `${path}/endingId`,
        message: `unknown ending ${route.endingId}`,
      });
      return;
    }
    const key = routeKey(route.goalId, route.sourceEventId);
    if (claimed.has(key)) {
      diagnostics.push({
        code: "INVALID_RECOVERY_ROUTE",
        path: `${path}/sourceEventId`,
        message: `duplicate route for ${route.goalId}/${route.sourceEventId}`,
      });
      return;
    }
    claimed.add(key);
  });
  for (const [key, route] of expected) {
    if (claimed.has(key)) continue;
    diagnostics.push({
      code: "MISSING_RECOVERY_ROUTE",
      path: `${solutionFile}#routes`,
      message: `missing route for ${route.goalId}/${route.sourceEventId}`,
    });
  }
  return sorted(diagnostics);
}

function replayModel(currentStep: () => SolutionStep): JsonModel {
  return async <T>(request: ModelRequest<T>): Promise<T> => {
    if (request.purpose === "npc") {
      const input = request.input as { character: { id: string } };
      return { characterId: input.character.id } as T;
    }
    const input = request.input as {
      trigger: "none" | "stalled" | "blocked_goal" | "phase_entry";
      eligibleEvents: Array<{ id: string; actorIds: string[] }>;
    };
    const selected = currentStep().directorEventIds ?? [];
    const eligible = new Map(input.eligibleEvents.map((event) => [event.id, event]));
    if (selected.some((id) => !eligible.has(id))) {
      throw new Error("declared Director event is not eligible");
    }
    return {
      eventIds: selected,
      awakenCharacterIds: [
        ...new Set(selected.flatMap((id) => eligible.get(id)!.actorIds)),
      ].sort(compareText),
      reasonCode: input.trigger,
    } as T;
  };
}

async function replayRoutes(
  root: string,
  solutionFile: string,
  solution: Solution,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  for (const [routeIndex, route] of solution.routes.entries()) {
    const routePath = `${solutionFile}#routes/${routeIndex}`;
    const db = openDatabase(":memory:");
    let stepIndex = 0;
    try {
      const story = await StoryRepository.open(root);
      const goal = story.storyIndex.recoveryGoals.find(
        ({ goalId }) => goalId === route.goalId,
      )!;
      const sourceIds = new Set([
        ...goal.recoveryEventIds,
        goal.alternateEventId,
      ]);
      const run = await getOrCreateRun(
        db,
        `solution-${routeIndex}`,
        story,
        route.seed,
      );
      let step = route.steps[0]!;
      const model = replayModel(() => step);
      let lastRecoveryEventId: string | undefined;
      for ([stepIndex, step] of route.steps.entries()) {
        const recoveryBeforeTurn = lastRecoveryEventId;
        const result = await runTurn({
          db,
          story,
          runId: run.id,
          requestId: `solution-${routeIndex}-${stepIndex}`,
          expectedTurn: stepIndex,
          action: step.action as PlayerAction,
          model,
        });
        const actualEventIds = result.events.flatMap((event) =>
          event.type === "story.event" ? [event.eventId] : [],
        );
        if (!isDeepStrictEqual(actualEventIds, step.expectEventIds)) {
          throw new Error(
            `expected events ${JSON.stringify(step.expectEventIds)}, received ${JSON.stringify(actualEventIds)}`,
          );
        }
        const endingId = loadRun(db, run.id).endingId;
        if (
          endingId !== undefined &&
          recoveryBeforeTurn !== route.sourceEventId
        ) {
          throw new Error(
            `ending ${endingId} was reached before recovery event ${route.sourceEventId}`,
          );
        }
        for (const event of result.events) {
          if (
            event.type === "story.event" &&
            event.source === "event" &&
            sourceIds.has(event.eventId)
          ) {
            lastRecoveryEventId = event.eventId;
          }
        }
      }
      if (lastRecoveryEventId !== route.sourceEventId) {
        diagnostics.push({
          code: "BROKEN_RECOVERY_ROUTE",
          path: `${routePath}/sourceEventId`,
          message: `last recovery event was ${lastRecoveryEventId ?? "none"}`,
        });
        continue;
      }
      const endingId = loadRun(db, run.id).endingId;
      if (endingId !== route.endingId) {
        diagnostics.push({
          code: "BROKEN_RECOVERY_ROUTE",
          path: `${routePath}/endingId`,
          message: `expected ending ${route.endingId}, reached ${endingId ?? "none"}`,
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "BROKEN_RECOVERY_ROUTE",
        path: `${routePath}/steps/${stepIndex}`,
        message: errorMessage(error),
      });
    } finally {
      db.close();
    }
  }
  return sorted(diagnostics);
}

export async function checkStory(root: string): Promise<Diagnostic[]> {
  const structural = await validateStory(root);
  if (structural.length > 0) return structural;

  const story = await StoryRepository.open(root);
  const goals = story.storyIndex.recoveryGoals;
  const solutionFile = story.storyIndex.solutionFile;
  if (goals.length === 0) {
    return solutionFile
      ? [
          {
            code: "INVALID_RECOVERY_ROUTE",
            path: "story/index.json#solutionFile",
            message: "a story without recovery goals must not declare a solution file",
          },
        ]
      : [];
  }
  if (!solutionFile) {
    return [
      {
        code: "MISSING_RECOVERY_ROUTE",
        path: "story/index.json#solutionFile",
        message: "a recovery story requires a solution file",
      },
    ];
  }

  let solution: Solution;
  try {
    solution = await readStoryJson(root, solutionFile, SolutionSchema);
  } catch (error) {
    return [
      {
        code: "INVALID_RECOVERY_ROUTE",
        path: solutionFile,
        message: errorMessage(error),
      },
    ];
  }
  const coverage = validateCoverage(story, solutionFile, solution);
  return coverage.length > 0
    ? coverage
    : replayRoutes(root, solutionFile, solution);
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.env.STORY_ROOT;
  if (!root) {
    console.error("usage: bun scripts/check-story.ts <story-root>");
    process.exit(2);
  }
  const diagnostics = await checkStory(root);
  for (const item of diagnostics) {
    console.error(`${item.code} ${item.path}: ${item.message}`);
  }
  process.exit(diagnostics.length === 0 ? 0 : 1);
}
