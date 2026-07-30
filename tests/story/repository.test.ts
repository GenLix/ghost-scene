import { expect, test } from "bun:test";

import { StoryRepository } from "../../src/story/repository";

test("opening a story reads indexes but not character or location chunks", async () => {
  const story = await StoryRepository.open("stories/fixture");
  expect(story.readTrace()).toEqual([
    "manifest.json",
    "world/index.json",
    "characters/index.json",
    "story/index.json",
  ]);

  await story.loadCharacter("lin_qiu");
  expect(story.readTrace().some((path) => path.endsWith("lin_qiu.json"))).toBe(true);
  expect(story.readTrace().some((path) => path.endsWith("chief.json"))).toBe(false);
  expect(story.readTrace().some((path) => path.endsWith("village_gate.json"))).toBe(false);
});

test("entity loaders resolve indexed chunks once", async () => {
  const story = await StoryRepository.open("stories/fixture");

  expect((await story.loadLocation("village_gate")).id).toBe("village_gate");
  expect((await story.loadBeat("opening")).id).toBe("opening");
  expect((await story.loadEvent("blocked_escape")).id).toBe("blocked_escape");
  await story.loadLocation("village_gate");

  expect(story.readTrace().filter((path) => path.endsWith("village_gate.json"))).toHaveLength(1);
  expect(story.readTrace().some((path) => path.startsWith("phone/"))).toBe(false);
});
