import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateStory } from "../../src/story/validate";

function copyFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-story-"));
  cpSync("stories/fixture", root, { recursive: true });
  return root;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function replaceStoryId(root: string, from: string, to: string): void {
  const replace = (value: any): any => {
    if (value === from) return to;
    if (Array.isArray(value)) return value.map(replace);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, replace(entry)]),
      );
    }
    return value;
  };
  for (const relative of new Bun.Glob("**/*.json").scanSync({
    cwd: root,
    onlyFiles: true,
  })) {
    const path = join(root, relative);
    writeJson(path, replace(readJson(path)));
  }
}

function configureTwoBeatEnding(root: string, trigger: "opening" | "after"): void {
  const storyIndexPath = join(root, "story/index.json");
  const storyIndex = readJson(storyIndexPath);
  storyIndex.beats.push({
    id: "after",
    file: "story/beats/after.json",
    phaseId: "opening",
    requiresBeatIds: ["opening"],
    requiredFlags: [],
  });
  storyIndex.endings[0].requiresBeatIds = ["opening", "after"];
  writeJson(storyIndexPath, storyIndex);

  const openingPath = join(root, "story/beats/opening.json");
  const opening = readJson(openingPath);
  opening.effects =
    trigger === "opening" ? [{ type: "reach_ending", endingId: "truth" }] : [];
  writeJson(openingPath, opening);
  writeJson(join(root, "story/beats/after.json"), {
    id: "after",
    conditions: [],
    effects: trigger === "after" ? [{ type: "reach_ending", endingId: "truth" }] : [],
    narrative: ["之后。"],
  });
}

test("fixture story has no diagnostics", async () => {
  expect(await validateStory("stories/fixture")).toEqual([]);
});

test("rejects coherent 129-character location, character, and item IDs", async () => {
  for (const [kind, id] of [
    ["location", "village_gate"],
    ["character", "lin_qiu"],
    ["item", "rope"],
  ] as const) {
    const atLimit = copyFixture();
    replaceStoryId(atLimit, id, kind[0]!.repeat(128));
    expect(await validateStory(atLimit), `${kind} at limit`).toEqual([]);

    const overLimit = copyFixture();
    replaceStoryId(overLimit, id, kind[0]!.repeat(129));
    expect(await validateStory(overLimit), `${kind} over limit`).not.toEqual(
      [],
    );
  }
});

test("rejects a coherent story entity ID with surrounding whitespace", async () => {
  const root = copyFixture();
  replaceStoryId(root, "lin_qiu", " lin_qiu");
  expect(await validateStory(root)).not.toEqual([]);
});

test("reports duplicate event actor IDs in both the index and chunk", async () => {
  const root = copyFixture();
  const indexPath = join(root, "story/index.json");
  const index = readJson(indexPath);
  index.events[0].actorIds = ["chief", "chief"];
  writeJson(indexPath, index);
  const chunkPath = join(root, "story/events/power_cut_escape.json");
  const chunk = readJson(chunkPath);
  chunk.actorIds = ["chief", "chief"];
  writeJson(chunkPath, chunk);

  expect(
    (await validateStory(root)).filter(
      ({ code }) => code === "DUPLICATE_EVENT_ACTOR",
    ),
  ).toEqual([
    {
      code: "DUPLICATE_EVENT_ACTOR",
      path: "story/events/power_cut_escape.json#actorIds/1",
      message: "duplicate event actor chief",
    },
    {
      code: "DUPLICATE_EVENT_ACTOR",
      path: "story/index.json#events/0/actorIds/1",
      message: "duplicate event actor chief",
    },
  ]);
});

test("reports an event that moves a character omitted from its actor IDs", async () => {
  const root = copyFixture();
  const chunkPath = join(root, "story/events/mist_bell.json");
  const chunk = readJson(chunkPath);
  chunk.effects = [
    {
      type: "move_character",
      characterId: "chief",
      locationId: "ancestral_hall",
    },
  ];
  writeJson(chunkPath, chunk);

  expect(
    (await validateStory(root)).map(({ code, path }) => ({ code, path })),
  ).toContainEqual({
    code: "INVALID_CHUNK",
    path: "story/events/mist_bell.json",
  });
});

test("reports every unknown authored visual reference", async () => {
  const root = copyFixture();
  const unknown = "assets/not-allowlisted.svg";
  const worldPath = join(root, "world/index.json");
  const world = readJson(worldPath);
  world.formalMapImage = unknown;
  writeJson(worldPath, world);
  for (const relative of [
    "characters/chief.json",
    "story/beats/truth_revealed.json",
    "story/events/mist_bell.json",
  ]) {
    const chunkPath = join(root, relative);
    const chunk = readJson(chunkPath);
    chunk.image = unknown;
    writeJson(chunkPath, chunk);
  }

  expect(
    (await validateStory(root)).filter(({ code }) => code === "UNKNOWN_ASSET"),
  ).toEqual([
    {
      code: "UNKNOWN_ASSET",
      path: "characters/chief.json#image",
      message: `unknown asset ${unknown}`,
    },
    {
      code: "UNKNOWN_ASSET",
      path: "story/beats/truth_revealed.json#image",
      message: `unknown asset ${unknown}`,
    },
    {
      code: "UNKNOWN_ASSET",
      path: "story/events/mist_bell.json#image",
      message: `unknown asset ${unknown}`,
    },
    {
      code: "UNKNOWN_ASSET",
      path: "world/index.json#formalMapImage",
      message: `unknown asset ${unknown}`,
    },
  ]);
});

test("all authored visuals remain optional", async () => {
  const root = copyFixture();
  const worldPath = join(root, "world/index.json");
  const world = readJson(worldPath);
  delete world.formalMapImage;
  writeJson(worldPath, world);
  for (const relative of [
    "world/village_gate.json",
    "world/ancestral_hall.json",
    "characters/lin_qiu.json",
    "characters/chief.json",
    "story/beats/truth_revealed.json",
  ]) {
    const chunkPath = join(root, relative);
    const chunk = readJson(chunkPath);
    delete chunk.image;
    writeJson(chunkPath, chunk);
  }

  expect(await validateStory(root)).toEqual([]);
});

test("relationships reject unknown, duplicate, and self targets", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.protagonist.relationships = [
    { characterId: "chief", description: "first" },
    { characterId: "chief", description: "duplicate" },
    { characterId: "player", description: "self" },
    { characterId: "missing", description: "unknown" },
  ];
  writeJson(manifestPath, manifest);

  const characterPath = join(root, "characters/lin_qiu.json");
  const character = readJson(characterPath);
  character.relationships = [
    { characterId: "player", description: "first" },
    { characterId: "player", description: "duplicate" },
    { characterId: "lin_qiu", description: "self" },
    { characterId: "missing", description: "unknown" },
  ];
  writeJson(characterPath, character);

  const diagnostics = await validateStory(root);
  expect(
    diagnostics.filter(({ code }) => code === "DUPLICATE_RELATIONSHIP"),
  ).toHaveLength(2);
  expect(
    diagnostics.filter(({ code }) => code === "SELF_RELATIONSHIP"),
  ).toHaveLength(2);
  expect(
    diagnostics.filter(({ code }) => code === "UNKNOWN_CHARACTER"),
  ).toHaveLength(2);
});

test("an NPC cannot occupy the reserved player identity", async () => {
  const root = copyFixture();
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters[1].id = "player";
  writeJson(indexPath, index);

  const characterPath = join(root, "characters/chief.json");
  const character = readJson(characterPath);
  character.id = "player";
  writeJson(characterPath, character);

  expect(
    (await validateStory(root))
      .filter(({ code }) => code === "DUPLICATE_ID")
      .map(({ path }) => path),
  ).toEqual(["manifest.json#protagonist/id"]);
});

test("aggregates and sorts an unreachable ending and missing asset", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push("assets/missing.svg");
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const storyIndexPath = join(root, "story/index.json");
  const fixtureStoryIndex = readJson(storyIndexPath);
  fixtureStoryIndex.endings = [{ id: "never", title: "永远无法抵达", requiresBeatIds: ["missing-beat"] }];
  writeFileSync(storyIndexPath, JSON.stringify(fixtureStoryIndex));

  const diagnostics = await validateStory(root);
  expect(diagnostics.map(({ code }) => code)).toEqual([
    "MISSING_ASSET",
    "UNKNOWN_BEAT",
    "UNKNOWN_ENDING",
    "UNREACHABLE_ENDING",
  ]);
  expect(diagnostics.map(({ path }) => path)).toEqual([
    "assets/missing.svg",
    "story/index.json#endings/0/requiresBeatIds/0",
    "story/beats/truth_revealed.json#effects/0",
    "story/index.json#endings/never",
  ]);
});

test("an ending is unreachable when its required beat never reaches it", async () => {
  const root = copyFixture();
  const beatPath = join(root, "story/beats/truth_revealed.json");
  const beat = readJson(beatPath);
  beat.effects = [];
  writeJson(beatPath, beat);

  expect((await validateStory(root)).map(({ code }) => code)).toContain("UNREACHABLE_ENDING");
});

test("a beat dependency cycle is structurally unreachable", async () => {
  const root = copyFixture();
  const storyIndexPath = join(root, "story/index.json");
  const storyIndex = readJson(storyIndexPath);
  storyIndex.beats[0].requiresBeatIds = ["opening"];
  writeJson(storyIndexPath, storyIndex);

  expect((await validateStory(root)).map(({ code }) => code)).toContain("UNREACHABLE_ENDING");
});

test("an ending cannot fire before a later required beat completes", async () => {
  const root = copyFixture();
  configureTwoBeatEnding(root, "opening");

  expect((await validateStory(root)).map(({ code }) => code)).toContain("UNREACHABLE_ENDING");
});

test("an ending can fire from a required beat after all predecessors complete", async () => {
  const root = copyFixture();
  configureTwoBeatEnding(root, "after");

  expect((await validateStory(root)).map(({ code }) => code)).not.toContain(
    "UNREACHABLE_ENDING",
  );
});

test("rejects every ending effect site that can bypass its required beat chain", async () => {
  const root = copyFixture();
  configureTwoBeatEnding(root, "after");

  const openingPath = join(root, "story/beats/opening.json");
  const opening = readJson(openingPath);
  opening.effects.push({ type: "reach_ending", endingId: "truth" });
  writeJson(openingPath, opening);

  const eventPath = join(root, "story/events/mist_bell.json");
  const event = readJson(eventPath);
  event.effects.push({ type: "reach_ending", endingId: "truth" });
  writeJson(eventPath, event);

  const itemsPath = join(root, "items.json");
  const items = readJson(itemsPath);
  items[0].useOutcomes[0].effects.push({
    type: "reach_ending",
    endingId: "truth",
  });
  writeJson(itemsPath, items);

  expect(
    (await validateStory(root))
      .filter(({ code }) => code === "ENDING_BYPASS")
      .map(({ path }) => path),
  ).toEqual([
    "items.json#items/0/useOutcomes/0/effects/2",
    "story/beats/opening.json#effects/0",
    "story/beats/truth_revealed.json#effects/0",
    "story/events/mist_bell.json#effects/0",
  ]);
});

test("reports all broken indexed references without stopping", async () => {
  const root = copyFixture();

  const hallPath = join(root, "world/ancestral_hall.json");
  const hall = readJson(hallPath);
  hall.exits = [];
  writeFileSync(hallPath, JSON.stringify(hall));

  const characterPath = join(root, "characters/chief.json");
  const character = readJson(characterPath);
  character.initialLocationId = "missing-place";
  writeFileSync(characterPath, JSON.stringify(character));

  const beatPath = join(root, "story/beats/opening.json");
  const beat = readJson(beatPath);
  beat.effects = [
    { type: "move_character", characterId: "missing-person", locationId: "missing-place" },
    { type: "advance_phase", phaseId: "missing-phase" },
    { type: "reach_ending", endingId: "missing-ending" },
  ];
  writeFileSync(beatPath, JSON.stringify(beat));

  const codes = (await validateStory(root)).map(({ code }) => code);
  expect(codes).toContain("ONE_WAY_EXIT");
  expect(codes).toContain("UNKNOWN_CHARACTER");
  expect(codes).toContain("UNKNOWN_ENDING");
  expect(codes).toContain("UNKNOWN_LOCATION");
  expect(codes).toContain("UNKNOWN_PHASE");
  expect(codes.length).toBeGreaterThanOrEqual(5);
});

test("rejects location chunks whose exits contradict the compact map index", async () => {
  const root = copyFixture();
  for (const relative of [
    "world/village_gate.json",
    "world/ancestral_hall.json",
  ]) {
    const path = join(root, relative);
    const location = readJson(path);
    location.exits = [];
    writeJson(path, location);
  }

  expect(
    (await validateStory(root))
      .filter(({ code }) => code === "LOCATION_EXIT_MISMATCH")
      .map(({ path }) => path),
  ).toEqual([
    "world/ancestral_hall.json#exits",
    "world/village_gate.json#exits",
  ]);
});

test("rejects a location chunk whose name contradicts the compact map index", async () => {
  const root = copyFixture();
  const path = join(root, "world/village_gate.json");
  const location = readJson(path);
  location.name = "伪造村口";
  writeJson(path, location);

  expect(
    (await validateStory(root)).filter(
      ({ code }) => code === "LOCATION_INDEX_MISMATCH",
    ),
  ).toEqual([
    {
      code: "LOCATION_INDEX_MISMATCH",
      path: "world/village_gate.json#name",
      message: "location village_gate name must match its map index",
    },
  ]);
});

test("offline conditions reserve player for protagonist location checks", async () => {
  const root = copyFixture();
  const path = join(root, "story/beats/opening.json");
  const beat = readJson(path);
  beat.conditions.push({
    type: "location",
    characterId: "player",
    locationId: "ancestral_hall",
  });
  writeJson(path, beat);

  expect(await validateStory(root)).toEqual([]);
});

test("player item-holder conditions require the reserved player holder ID", async () => {
  const root = copyFixture();
  const path = join(root, "story/beats/opening.json");
  const beat = readJson(path);
  beat.conditions.push({
    type: "item_holder",
    itemId: "rope",
    holderType: "player",
    holderId: "impostor",
  });
  writeJson(path, beat);

  expect(
    (await validateStory(root)).filter(
      ({ code }) => code === "INVALID_ITEM_HOLDER",
    ),
  ).toEqual([
    {
      code: "INVALID_ITEM_HOLDER",
      path: "story/beats/opening.json#conditions/0",
      message: "player-held items must use holder id player",
    },
  ]);
});

for (const mismatch of [
  {
    name: "character initial location",
    mutate(root: string) {
      const path = join(root, "characters/chief.json");
      const character = readJson(path);
      character.initialLocationId = "ancestral_hall";
      writeJson(path, character);
    },
    code: "CHARACTER_INDEX_MISMATCH",
  },
  {
    name: "event actors",
    mutate(root: string) {
      const path = join(root, "story/events/power_cut_escape.json");
      const event = readJson(path);
      event.actorIds = [];
      writeJson(path, event);
    },
    code: "EVENT_INDEX_MISMATCH",
  },
  {
    name: "manifest and item holder",
    mutate(root: string) {
      const path = join(root, "items.json");
      const items = readJson(path);
      items[0].initialHolder.id = "village_gate";
      writeJson(path, items);
    },
    code: "INCONSISTENT_INITIAL_ITEM",
  },
  {
    name: "initial location item list",
    mutate(root: string) {
      const path = join(root, "world/ancestral_hall.json");
      const location = readJson(path);
      location.itemIds = ["rope"];
      writeJson(path, location);
    },
    code: "LOCATION_ITEM_MISMATCH",
  },
] as const) {
  test(`release validation rejects mismatched ${mismatch.name}`, async () => {
    const root = copyFixture();
    mismatch.mutate(root);
    expect((await validateStory(root)).map(({ code }) => code)).toContain(
      mismatch.code,
    );
  });
}

test("release validation rejects every indexed chunk ID mismatch", async () => {
  for (const relative of [
    "characters/chief.json",
    "story/events/power_cut_escape.json",
    "story/beats/opening.json",
    "phone/pages/missing_person.json",
  ]) {
    const root = copyFixture();
    const path = join(root, relative);
    const chunk = readJson(path);
    chunk.id = "impostor";
    writeJson(path, chunk);
    expect(
      (await validateStory(root))
        .filter(({ code }) => code === "ID_MISMATCH")
        .map(({ path: diagnosticPath }) => diagnosticPath),
    ).toEqual([relative]);
  }
});

test("reports a blocked actor whose alternate event does not exist", async () => {
  const root = copyFixture();
  const beatPath = join(root, "story/beats/opening.json");
  const beat = readJson(beatPath);
  beat.blockedActors = [{ characterId: "chief", alternateEventId: "missing-event" }];
  writeFileSync(beatPath, JSON.stringify(beat));

  const diagnostics = await validateStory(root);
  expect(diagnostics.map(({ code }) => code)).toContain("UNKNOWN_EVENT");
  expect(diagnostics.find(({ code }) => code === "UNKNOWN_EVENT")?.path).toBe(
    "story/beats/opening.json#blockedActors/0/alternateEventId",
  );
});

test("requires exactly one alternate target for each blocked actor", async () => {
  for (const blockedActor of [
    { characterId: "chief" },
    { characterId: "chief", alternateBeatId: "opening", alternateEventId: "power_cut_escape" },
  ]) {
    const root = copyFixture();
    const beatPath = join(root, "story/beats/opening.json");
    const beat = readJson(beatPath);
    beat.blockedActors = [blockedActor];
    writeFileSync(beatPath, JSON.stringify(beat));

    expect((await validateStory(root)).map(({ code }) => code)).toContain("INVALID_CHUNK");
  }
});

test("rejects a blocked actor that alternates to its own beat", async () => {
  const root = copyFixture();
  const beatPath = join(root, "story/beats/opening.json");
  const beat = readJson(beatPath);
  beat.blockedActors = [{ characterId: "chief", alternateBeatId: "opening" }];
  writeJson(beatPath, beat);

  expect((await validateStory(root)).map(({ code }) => code)).toContain("SELF_ALTERNATE_BEAT");
});

test("requires every recovery goal to declare its blocked characters", async () => {
  const root = copyFixture();
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  delete story.recoveryGoals[0].blockedCharacterIds;
  writeJson(storyPath, story);

  expect((await validateStory(root)).map(({ code }) => code)).toContain("INVALID_INDEX");
});

test("bounds and deduplicates blocked characters in each recovery goal", async () => {
  for (const blockedCharacterIds of [
    [],
    ["chief", "chief"],
    Array.from({ length: 17 }, (_, index) => `npc_${index}`),
  ]) {
    const root = copyFixture();
    const storyPath = join(root, "story/index.json");
    const story = readJson(storyPath);
    story.recoveryGoals[0].blockedCharacterIds = blockedCharacterIds;
    writeJson(storyPath, story);

    expect((await validateStory(root)).map(({ code }) => code)).toContain(
      "INVALID_INDEX",
    );
  }
});

test("rejects an unknown blocked character at its stable index path", async () => {
  const root = copyFixture();
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  story.recoveryGoals[0].blockedCharacterIds = ["missing"];
  writeJson(storyPath, story);

  expect(
    (await validateStory(root))
      .filter(({ code }) => code === "UNKNOWN_CHARACTER")
      .map(({ path }) => path),
  ).toEqual(["story/index.json#recoveryGoals/0/blockedCharacterIds/0"]);
});

test("rejects malformed or conflicting recovery goal declarations", async () => {
  const valid = {
    goalId: "culprit_reaches_victim",
    blockedWhenFlag: "culprit_bound",
    blockedCharacterIds: ["chief"],
    recoveryEventIds: ["power_cut_escape"],
    maxRecoveryAttempts: 1,
    alternateEventId: "culprit_remains_bound",
  };
  for (const recoveryGoals of [
    [{ ...valid, maxRecoveryAttempts: 0 }],
    [{ ...valid, alternateEventId: "power_cut_escape" }],
  ]) {
    const root = copyFixture();
    const storyPath = join(root, "story/index.json");
    const story = readJson(storyPath);
    story.recoveryGoals = recoveryGoals;
    writeJson(storyPath, story);
    expect((await validateStory(root)).map(({ code }) => code)).toContain("INVALID_INDEX");
  }

  const missingRoot = copyFixture();
  const missingPath = join(missingRoot, "story/index.json");
  const missingStory = readJson(missingPath);
  missingStory.recoveryGoals = [
    {
      ...valid,
      recoveryEventIds: ["missing_recovery"],
      alternateEventId: "missing_alternate",
    },
  ];
  writeJson(missingPath, missingStory);
  expect(
    (await validateStory(missingRoot))
      .filter(({ code }) => code === "UNKNOWN_EVENT")
      .map(({ path }) => path),
  ).toEqual([
    "story/index.json#recoveryGoals/0/alternateEventId",
    "story/index.json#recoveryGoals/0/recoveryEventIds/0",
  ]);

  const duplicateRoot = copyFixture();
  const duplicatePath = join(duplicateRoot, "story/index.json");
  const duplicateStory = readJson(duplicatePath);
  duplicateStory.recoveryGoals = [valid, valid];
  writeJson(duplicatePath, duplicateStory);
  expect((await validateStory(duplicateRoot)).map(({ code }) => code)).toContain(
    "DUPLICATE_ID",
  );
});

test("recovery events must consistently represent their blocked flag and goal", async () => {
  for (const [goalId, blockedWhenFlag] of [
    ["wrong_goal", "culprit_bound"],
    ["culprit_reaches_victim", "different_flag"],
  ]) {
    const root = copyFixture();
    const storyPath = join(root, "story/index.json");
    const story = readJson(storyPath);
    story.recoveryGoals = [
      {
        goalId,
        blockedWhenFlag,
        blockedCharacterIds: ["chief"],
        recoveryEventIds: ["power_cut_escape"],
        maxRecoveryAttempts: 1,
        alternateEventId: "culprit_remains_bound",
      },
    ];
    writeJson(storyPath, story);

    expect((await validateStory(root)).map(({ code }) => code)).toContain(
      "INCONSISTENT_RECOVERY_EVENT",
    );
  }

  const repeatableAlternateRoot = copyFixture();
  const repeatableAlternatePath = join(
    repeatableAlternateRoot,
    "story/index.json",
  );
  const repeatableAlternateStory = readJson(repeatableAlternatePath);
  repeatableAlternateStory.events.find(
    (event: any) => event.id === "culprit_remains_bound",
  ).repeatable = true;
  writeJson(repeatableAlternatePath, repeatableAlternateStory);
  expect(
    (await validateStory(repeatableAlternateRoot)).map(({ code }) => code),
  ).toContain("REPEATABLE_ALTERNATE_EVENT");
});

test("accepts exact blocked-goal triggers on recovery and alternate events", async () => {
  const root = copyFixture();
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  const recoveryEventIds = new Set([
    ...story.recoveryGoals[0].recoveryEventIds,
    story.recoveryGoals[0].alternateEventId,
  ]);
  for (const event of story.events) {
    if (recoveryEventIds.has(event.id)) {
      event.trigger = {
        type: "blocked_goal",
        goalId: story.recoveryGoals[0].goalId,
      };
    }
  }
  writeJson(storyPath, story);

  expect(await validateStory(root)).toEqual([]);
});

test("validates compact initial item holders and authored trigger references", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.initialItemHolders = [
    {
      itemId: "key",
      holder: { type: "location", id: "village_gate" },
    },
  ];
  writeJson(manifestPath, manifest);
  writeJson(join(root, "items.json"), [
    {
      id: "key",
      name: "钥匙",
      description: "旧钥匙。",
      initialHolder: { type: "player", id: "player" },
      actions: ["inspect"],
    },
  ]);
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  story.events[0].trigger = { type: "blocked_goal", goalId: "missing_goal" };
  writeJson(storyPath, story);

  const diagnostics = await validateStory(root);
  expect(diagnostics.map(({ code }) => code)).toContain(
    "INCONSISTENT_INITIAL_ITEM",
  );
  expect(diagnostics.map(({ code }) => code)).toContain(
    "UNKNOWN_RECOVERY_GOAL",
  );
});

test("validates authored item use outcome targets, conditions, and effects", async () => {
  const root = copyFixture();
  const itemsPath = join(root, "items.json");
  const items = readJson(itemsPath);
  items[0].useOutcomes[0].targetId = "not-authored";
  items[0].useOutcomes[0].conditions = [
    {
      type: "location",
      characterId: "missing-character",
      locationId: "missing-location",
    },
    {
      type: "item_holder",
      itemId: "missing-item",
      holderType: "character",
      holderId: "missing-holder",
    },
  ];
  items[0].useOutcomes[0].effects = [
    {
      type: "move_character",
      characterId: "missing-character",
      locationId: "missing-location",
    },
    { type: "advance_phase", phaseId: "missing-phase" },
    { type: "reach_ending", endingId: "missing-ending" },
  ];
  items[0].useTargets.push("missing-use-target");
  writeJson(itemsPath, items);

  const codes = (await validateStory(root)).map(({ code }) => code);
  expect(codes).toContain("INVALID_ITEM_USE_TARGET");
  expect(codes).toContain("UNKNOWN_ITEM_USE_TARGET");
  expect(codes).toContain("UNKNOWN_CHARACTER");
  expect(codes).toContain("UNKNOWN_LOCATION");
  expect(codes).toContain("UNKNOWN_ITEM");
  expect(codes).toContain("UNKNOWN_PHASE");
  expect(codes).toContain("UNKNOWN_ENDING");
});

test("random events cannot be forced or referenced by recovery goals", async () => {
  const root = copyFixture();
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  const power = story.events.find(
    (event: any) => event.id === "power_cut_escape",
  );
  power.trigger = { type: "random", weight: 1 };
  power.forced = true;
  writeJson(storyPath, story);

  const codes = (await validateStory(root)).map(({ code }) => code);
  expect(codes).toContain("RANDOM_EVENT_FORCED");
  expect(codes).toContain("RANDOM_EVENT_RECOVERY");
});

test("event indexes and chunks enforce Director actor and summary limits", async () => {
  const indexRoot = copyFixture();
  const indexPath = join(indexRoot, "story/index.json");
  const indexStory = readJson(indexPath);
  indexStory.events[0].actorIds = Array.from(
    { length: 17 },
    (_, index) => `actor_${index}`,
  );
  writeJson(indexPath, indexStory);
  expect((await validateStory(indexRoot)).map(({ code }) => code)).toContain(
    "INVALID_INDEX",
  );

  for (const mutation of [
    { actorIds: Array.from({ length: 17 }, (_, index) => `actor_${index}`) },
    { summary: "x".repeat(2_001) },
  ]) {
    const chunkRoot = copyFixture();
    const chunkPath = join(
      chunkRoot,
      "story/events/power_cut_escape.json",
    );
    const chunk = readJson(chunkPath);
    Object.assign(chunk, mutation);
    writeJson(chunkPath, chunk);
    expect((await validateStory(chunkRoot)).map(({ code }) => code)).toContain(
      "INVALID_CHUNK",
    );
  }
});

test("blocked goal tags use the shared story entity ID boundary", async () => {
  for (const [tag, invalid] of [
    ["g".repeat(128), false],
    ["g".repeat(129), true],
    [" padded", true],
  ] as const) {
    const root = copyFixture();
    const storyPath = join(root, "story/index.json");
    const story = readJson(storyPath);
    story.events[0].blockedGoalTags = [tag];
    writeJson(storyPath, story);

    expect(
      (await validateStory(root)).some(({ code }) => code === "INVALID_INDEX"),
    ).toBe(invalid);
  }
});

test("reports an oversized phase and location Director candidate group", async () => {
  const root = copyFixture();
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  story.events.push(
    ...Array.from({ length: 30 }, (_, index) => ({
      id: `global_${index}`,
      file: "story/events/power_cut_escape.json",
      phaseId: "opening",
      requiredFlags: [],
      actorIds: [],
      forced: false,
      blockedGoalTags: [],
    })),
  );
  writeJson(storyPath, story);

  const diagnostics = await validateStory(root);
  expect(
    diagnostics.filter(
      ({ code }) => code === "TOO_MANY_DIRECTOR_CANDIDATES",
    ),
  ).toEqual([
    {
      code: "TOO_MANY_DIRECTOR_CANDIDATES",
      path: "story/index.json#events",
      message:
        "phase opening at location ancestral_hall has 33 potential Director events; maximum is 32",
    },
  ]);
});

test("does not cap total events when phase and location groups stay bounded", async () => {
  const root = copyFixture();
  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  story.phases.push({ id: "later" });
  for (const phaseId of ["opening", "later"]) {
    story.events.push(
      ...Array.from({ length: 20 }, (_, index) => ({
        id: `${phaseId}_${index}`,
        file: "story/events/power_cut_escape.json",
        phaseId,
        locationId: "ancestral_hall",
        requiredFlags: [],
        actorIds: [],
        forced: false,
        blockedGoalTags: [],
      })),
    );
  }
  writeJson(storyPath, story);

  expect((await validateStory(root)).map(({ code }) => code)).not.toContain(
    "TOO_MANY_DIRECTOR_CANDIDATES",
  );
});

test("rejects a phone index reference when phone is disabled", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.capabilities.phone = { enabled: false, index: "phone/index.json" };
  writeFileSync(manifestPath, JSON.stringify(manifest));

  expect((await validateStory(root)).map(({ code }) => code)).toContain("PHONE_DISABLED_REFERENCE");
});

test("validates every formal-map condition reference", async () => {
  const root = copyFixture();
  const worldPath = join(root, "world/index.json");
  const world = readJson(worldPath);
  world.formalMapConditions = [
    {
      type: "location",
      characterId: "unknown_character",
      locationId: "unknown_location",
    },
    {
      type: "item_holder",
      itemId: "unknown_item",
      holderType: "location",
      holderId: "unknown_holder_location",
    },
  ];
  writeJson(worldPath, world);

  const diagnostics = await validateStory(root);
  expect(
    diagnostics
      .filter(({ code }) => code === "UNKNOWN_CHARACTER")
      .map(({ path }) => path),
  ).toEqual(["world/index.json#formalMapConditions/0"]);
  expect(
    diagnostics
      .filter(({ code }) => code === "UNKNOWN_ITEM")
      .map(({ path }) => path),
  ).toEqual(["world/index.json#formalMapConditions/1"]);
  expect(
    diagnostics
      .filter(({ code }) => code === "UNKNOWN_LOCATION")
      .map(({ path }) => path),
  ).toEqual([
    "world/index.json#formalMapConditions/0",
    "world/index.json#formalMapConditions/1",
  ]);
});

test("disabled-phone recovery preserves unrelated strict-schema errors", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.capabilities.phone = {
    enabled: false,
    index: "phone/index.json",
    unexpected: true,
  };
  writeJson(manifestPath, manifest);
  for (const relative of [
    "world/village_gate.json",
    "world/ancestral_hall.json",
  ]) {
    const path = join(root, relative);
    const location = readJson(path);
    delete location.image;
    location.itemIds = [];
    writeJson(path, location);
  }
  const truthPath = join(root, "story/beats/truth_revealed.json");
  const truth = readJson(truthPath);
  truth.conditions = truth.conditions.filter(
    (condition: any) => condition.type !== "item_holder",
  );
  writeJson(truthPath, truth);

  expect((await validateStory(root)).map(({ code }) => code)).toEqual([
    "INVALID_STORY",
    "PHONE_DISABLED_REFERENCE",
  ]);
});

test("invalid startup indexes and a disabled-phone reference aggregate independently", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.capabilities.phone = { enabled: false, index: "phone/index.json" };
  writeJson(manifestPath, manifest);
  writeFileSync(join(root, "world/index.json"), "{bad-world");
  writeFileSync(join(root, "characters/index.json"), "{bad-characters");

  const diagnostics = await validateStory(root);
  expect(diagnostics.map(({ code }) => code)).toContain("PHONE_DISABLED_REFERENCE");
  expect(
    diagnostics.filter(({ code }) => code === "INVALID_INDEX").map(({ path }) => path),
  ).toEqual(["characters/index.json", "world/index.json"]);
});

test("reports duplicate IDs and still parses every duplicate indexed file", async () => {
  const root = copyFixture();

  const worldPath = join(root, "world/index.json");
  const world = readJson(worldPath);
  world.locations.push({ ...world.locations[0], file: "world/duplicate.json" });
  writeJson(worldPath, world);
  writeFileSync(join(root, "world/duplicate.json"), "{bad-location");

  const charactersPath = join(root, "characters/index.json");
  const characters = readJson(charactersPath);
  characters.characters.push({ ...characters.characters[0] });
  writeJson(charactersPath, characters);

  const storyPath = join(root, "story/index.json");
  const story = readJson(storyPath);
  story.phases.push({ ...story.phases[0] });
  story.beats.push({ ...story.beats[0], file: "story/beats/duplicate.json" });
  story.events.push({ ...story.events[0] });
  story.endings.push({ ...story.endings[0] });
  writeJson(storyPath, story);
  writeFileSync(join(root, "story/beats/duplicate.json"), "{bad-beat");

  const item = {
    id: "rope",
    name: "绳子",
    description: "一根绳子。",
    initialHolder: { type: "player", id: "player" },
    actions: ["inspect"],
  };
  writeJson(join(root, "items.json"), [item, item]);

  const phonePath = join(root, "phone/index.json");
  const phone = readJson(phonePath);
  phone.pages.push({ ...phone.pages[0] });
  writeJson(phonePath, phone);

  const diagnostics = await validateStory(root);
  expect(
    diagnostics.filter(({ code }) => code === "DUPLICATE_ID").map(({ path }) => path),
  ).toEqual([
    "characters/index.json#characters/2/id",
    "items.json#items/1/id",
    "phone/index.json#pages/1/id",
    "story/index.json#beats/4/id",
    "story/index.json#endings/1/id",
    "story/index.json#events/6/id",
    "story/index.json#phases/1/id",
    "world/index.json#locations/2/id",
  ]);
  expect(
    diagnostics.filter(({ code }) => code === "INVALID_CHUNK").map(({ path }) => path),
  ).toEqual(["story/beats/duplicate.json", "world/duplicate.json"]);
});

test("missing-asset ordering and messages are root-independent", async () => {
  const validateMissingAssets = async () => {
    const root = copyFixture();
    const manifestPath = join(root, "manifest.json");
    const manifest = readJson(manifestPath);
    manifest.assets.push("assets/ä.svg", "assets/z.svg");
    writeJson(manifestPath, manifest);
    return (await validateStory(root)).filter(({ code }) => code === "MISSING_ASSET");
  };

  const first = await validateMissingAssets();
  const second = await validateMissingAssets();
  expect(first.map(({ path }) => path)).toEqual(["assets/z.svg", "assets/ä.svg"]);
  expect(second).toEqual(first);
});

test("rejects an allowlisted asset directory", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "assets/directory"));
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push("assets/directory");
  writeJson(manifestPath, manifest);

  expect(
    (await validateStory(root)).filter(
      ({ path }) => path === "assets/directory",
    ),
  ).toEqual([
    {
      code: "INVALID_ASSET",
      path: "assets/directory",
      message: "asset must be a regular file",
    },
  ]);
});

test("rejects a canonical file claimed as both JSON and asset", async () => {
  const root = copyFixture();
  const shared = "assets/village-gate.json";
  cpSync(join(root, "world/village_gate.json"), join(root, shared));
  const worldPath = join(root, "world/index.json");
  const world = readJson(worldPath);
  world.locations[0].file = shared;
  writeJson(worldPath, world);
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push(shared);
  writeJson(manifestPath, manifest);

  expect(
    (await validateStory(root)).filter(
      ({ code }) => code === "RESOURCE_TYPE_CONFLICT",
    ),
  ).toEqual([
    {
      code: "RESOURCE_TYPE_CONFLICT",
      path: shared,
      message: "resource is claimed as both JSON and asset",
    },
  ]);
});

test("rejects a contained asset symlink alias of an indexed JSON file", async () => {
  const root = copyFixture();
  const json = "assets/village-gate.json";
  const alias = "assets/village-gate-alias.json";
  cpSync(join(root, "world/village_gate.json"), join(root, json));
  symlinkSync("village-gate.json", join(root, alias));
  const worldPath = join(root, "world/index.json");
  const world = readJson(worldPath);
  world.locations[0].file = json;
  writeJson(worldPath, world);
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push(alias);
  writeJson(manifestPath, manifest);

  expect(
    (await validateStory(root)).filter(
      ({ code }) => code === "RESOURCE_TYPE_CONFLICT",
    ),
  ).toEqual([
    {
      code: "RESOURCE_TYPE_CONFLICT",
      path: alias,
      message: "resource is claimed as both JSON and asset",
    },
  ]);
});

test("allows contained asset symlink aliases of regular assets", async () => {
  const root = copyFixture();
  const alias = "assets/village-gate-alias.svg";
  symlinkSync("village-gate.svg", join(root, alias));
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push(alias);
  writeJson(manifestPath, manifest);

  expect(await validateStory(root)).toEqual([]);
});

test("release replay rejects a structurally valid alternate that cannot finish", async () => {
  const root = copyFixture();
  const eventPath = join(root, "story/events/culprit_remains_bound.json");
  const event = readJson(eventPath);
  event.effects = [];
  writeJson(eventPath, event);
  const process = Bun.spawn(
    ["bun", "run", "story:check:release", root],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = await new Response(process.stderr).text();

  expect(await process.exited).toBe(1);
  expect(stderr).toContain(
    "BROKEN_RECOVERY_ROUTE story/solution.json#routes/2",
  );
});

test("ignores development checkpoints during release validation", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  writeFileSync(join(root, "checkpoints/broken.json"), "{not-json");

  expect(await validateStory(root)).toEqual([]);
});

test("checkpoint exclusion does not reject an allowlisted asset path", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "assets/checkpoints"), { recursive: true });
  cpSync(
    join(root, "assets/village-gate.svg"),
    join(root, "assets/checkpoints/village-gate.svg"),
  );
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push("assets/checkpoints/village-gate.svg");
  writeJson(manifestPath, manifest);

  expect(await validateStory(root)).toEqual([]);
});

test("rejects an indexed release chunk inside a checkpoints directory", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  cpSync(
    join(root, "characters/chief.json"),
    join(root, "checkpoints/chief.json"),
  );
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters.find(({ id }: { id: string }) => id === "chief").file =
    "checkpoints/chief.json";
  writeJson(indexPath, index);

  expect(
    (await validateStory(root)).filter(({ path }) => path === "checkpoints/chief.json"),
  ).toEqual([
    {
      code: "INVALID_CHUNK",
      path: "checkpoints/chief.json",
      message: "character path is invalid",
    },
  ]);
});

test("rejects an indexed release symlink that resolves into checkpoints", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  cpSync(
    join(root, "characters/chief.json"),
    join(root, "checkpoints/chief.json"),
  );
  writeFileSync(join(root, "checkpoints/broken.json"), "{not-json");
  symlinkSync(
    "../checkpoints/chief.json",
    join(root, "characters/checkpoint-link.json"),
  );
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters.find(({ id }: { id: string }) => id === "chief").file =
    "characters/checkpoint-link.json";
  writeJson(indexPath, index);

  expect(
    (await validateStory(root)).filter(
      ({ path }) => path === "characters/checkpoint-link.json",
    ),
  ).toEqual([
    {
      code: "INVALID_CHUNK",
      path: "characters/checkpoint-link.json",
      message: "character path is invalid",
    },
  ]);
});

test("rejects an indexed release symlink whose lexical path enters checkpoints", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  symlinkSync(
    "../characters/chief.json",
    join(root, "checkpoints/chief-link.json"),
  );
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters.find(({ id }: { id: string }) => id === "chief").file =
    "checkpoints/chief-link.json";
  writeJson(indexPath, index);

  expect(
    (await validateStory(root)).filter(
      ({ path }) => path === "checkpoints/chief-link.json",
    ),
  ).toEqual([
    {
      code: "INVALID_CHUNK",
      path: "checkpoints/chief-link.json",
      message: "character path is invalid",
    },
  ]);
});

test("CLI reserves exit 2 for usage and prints nothing for a valid story", async () => {
  const noStoryRoot: Record<string, string | undefined> = {
    ...process.env,
    BUN_OPTIONS: "--env-file=/dev/null",
  };
  delete noStoryRoot.STORY_ROOT;
  const missingRoot = Bun.spawn(["bun", "scripts/check-story.ts"], {
    stdout: "pipe",
    stderr: "pipe",
    env: noStoryRoot,
  });
  const missingRootError = await new Response(missingRoot.stderr).text();
  expect(await missingRoot.exited).toBe(2);
  expect(missingRootError).toBe("usage: bun scripts/check-story.ts <story-root>\n");

  const valid = Bun.spawn(["bun", "scripts/check-story.ts", "stories/fixture"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const validOutput = await new Response(valid.stderr).text();
  expect(await valid.exited).toBe(0);
  expect(validOutput).toBe("");
});

test("release story check accepts configured roots and reserves exit 2 for missing configuration", async () => {
  const noStoryRoot: Record<string, string | undefined> = {
    ...process.env,
    BUN_OPTIONS: "--env-file=/dev/null",
  };
  delete noStoryRoot.STORY_ROOT;
  const valid = Bun.spawn(["bun", "run", "story:check:release"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...noStoryRoot, STORY_ROOT: "stories/fixture" },
  });
  expect(await valid.exited).toBe(0);
  expect(await new Response(valid.stderr).text()).not.toContain("INVALID_");

  const invalid = Bun.spawn(["bun", "run", "story:check:release"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...noStoryRoot, STORY_ROOT: join(tmpdir(), "missing-story-root") },
  });
  expect(await invalid.exited).toBe(1);
  expect(await new Response(invalid.stderr).text()).toContain("INVALID_STORY");

  const missing = Bun.spawn(["bun", "run", "story:check:release"], {
    stdout: "pipe",
    stderr: "pipe",
    env: noStoryRoot,
  });
  expect(await missing.exited).toBe(2);
  expect(await new Response(missing.stderr).text()).toContain(
    "usage: bun scripts/check-story.ts <story-root>",
  );
});

test("fixture story check ignores an ambient release root", async () => {
  const gate = Bun.spawn(["bun", "run", "story:check"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      STORY_ROOT: join(tmpdir(), "ambient-invalid-story-root"),
    },
  });

  expect(await gate.exited).toBe(0);
  const stderr = await new Response(gate.stderr).text();
  expect(stderr).not.toContain("ambient-invalid-story-root");
  expect(stderr).not.toContain("INVALID_");
});
