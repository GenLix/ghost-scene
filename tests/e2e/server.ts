import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import { createHandler } from "../../src/server";
import { openDatabase } from "../../src/store/database";
import { StoryRepository } from "../../src/story/repository";

const model: JsonModel = async <T>(request: ModelRequest<T>) =>
  (request.purpose === "director"
    ? (() => {
        const input = request.input as {
          trigger: "none" | "stalled" | "blocked_goal" | "phase_entry";
          eligibleEvents: Array<{ id: string; actorIds: string[] }>;
        };
        const selected = input.eligibleEvents[0];
        return {
          eventIds: selected ? [selected.id] : [],
          awakenCharacterIds: selected?.actorIds ?? [],
          reasonCode: input.trigger,
        };
      })()
    : {
        characterId: String(
          (request.input as { character: { id: string } }).character.id,
        ),
      }) as T;

const handler = createHandler({
  db: openDatabase(":memory:"),
  story: await StoryRepository.open("stories/fixture"),
  model,
  limits: {
    maxConcurrentTurns: 100,
    turnsPerMinute: 10_000,
    newRunsPerMinute: 10_000,
  },
});

Bun.serve({
  port: 8791,
  fetch: handler,
});
