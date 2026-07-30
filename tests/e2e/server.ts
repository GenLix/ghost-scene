import type { JsonModel, ModelRequest } from "../../src/ai/call-json";
import { createHandler } from "../../src/server";
import { openDatabase } from "../../src/store/database";
import { StoryRepository } from "../../src/story/repository";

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
      }) as T;

const handler = createHandler({
  db: openDatabase(":memory:"),
  story: await StoryRepository.open("stories/fixture"),
  model,
});

Bun.serve({
  port: 8791,
  fetch: handler,
});
