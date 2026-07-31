import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { retrieveWorldSlice } from "../../src/runtime-harness/retrieve";
import { openDatabase } from "../../src/store/database";
import { getOrCreateRun } from "../../src/store/runs";
import { StoryRepository } from "../../src/story/repository";

function copiedFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ghost-retrieval-story-"));
  cpSync("stories/fixture", root, { recursive: true });
  return root;
}

function editStoryIndex(root: string, edit: (index: Record<string, unknown[]>) => void): void {
  const path = join(root, "story/index.json");
  const index = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown[]>;
  edit(index);
  writeFileSync(path, JSON.stringify(index));
}

test("talking at the gate loads only authoritative witnesses, private memories, and current chunks", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-a", story);
  db.query(
    "UPDATE characters SET state_json = '{\"fear\":2}' WHERE run_id = ? AND character_id = 'chief'",
  ).run(run.id);

  const slice = await retrieveWorldSlice({
    db,
    story,
    runId: run.id,
    action: { type: "talk", characterId: "lin_qiu", text: "你昨晚在哪里？" },
  });

  expect(slice.run).toEqual({
    id: run.id,
    turn: 0,
    phaseId: "opening",
    locationId: "village_gate",
    flags: {},
  });
  expect(slice.adjacentLocations).toEqual([{ id: "ancestral_hall", name: "祠堂" }]);
  expect(slice.affectedCharacterIds).toEqual(["chief", "lin_qiu"]);
  expect(slice.characters.map(({ definition }) => definition.id)).toEqual(["chief", "lin_qiu"]);
  expect(slice.characters[0]?.state).toEqual({
    characterId: "chief",
    locationId: "village_gate",
    values: { fear: 2 },
  });
  expect(
    slice.characters.every(({ definition, memories }) =>
      memories.every((memory) => memory.characterId === definition.id),
    ),
  ).toBe(true);
  expect(slice.candidateBeatIds).toEqual([]);
  expect(slice.candidateEventIds).toEqual(["village_pressure"]);
  expect(slice.storyReads).toEqual([
    "world/village_gate.json",
    "characters/chief.json",
    "characters/lin_qiu.json",
  ]);
  expect(story.readTrace()).not.toContain("world/ancestral_hall.json");
  expect(story.readTrace()).not.toContain("story/beats/opening.json");
  expect(story.readTrace()).not.toContain("story/events/power_cut_escape.json");
  expect(story.readTrace().some((path) => path.startsWith("phone/"))).toBe(false);
});

test("candidate filters are inclusive and forced actors wake only for eligible forced events", async () => {
  const root = copiedFixture();
  editStoryIndex(root, (index) => {
    index.beats = [
      {
        id: "opening",
        file: "story/beats/opening.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        minTurn: 3,
        maxTurn: 3,
      },
      {
        id: "dependent",
        file: "story/beats/opening.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        requiresBeatIds: ["opening"],
      },
      {
        id: "flagged",
        file: "story/beats/opening.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: ["culprit_bound"],
      },
      {
        id: "future",
        file: "story/beats/opening.json",
        phaseId: "opening",
        requiredFlags: [],
        minTurn: 4,
      },
      {
        id: "expired",
        file: "story/beats/opening.json",
        phaseId: "opening",
        requiredFlags: [],
        maxTurn: 2,
      },
      {
        id: "elsewhere",
        file: "story/beats/opening.json",
        phaseId: "opening",
        locationId: "ancestral_hall",
        requiredFlags: [],
      },
    ];
    index.events = [
      {
        id: "ordinary",
        file: "story/events/power_cut_escape.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: [],
        actorIds: ["chief"],
        forced: false,
        blockedGoalTags: [],
      },
      {
        id: "forced_recovery",
        file: "story/events/power_cut_escape.json",
        phaseId: "opening",
        locationId: "village_gate",
        requiredFlags: ["culprit_bound"],
        actorIds: ["lin_qiu"],
        forced: true,
        blockedGoalTags: ["culprit_reaches_victim"],
        minTurn: 3,
        maxTurn: 3,
      },
      {
        id: "wrong_phase",
        file: "story/events/power_cut_escape.json",
        phaseId: "later",
        requiredFlags: [],
        actorIds: ["chief"],
        forced: true,
        blockedGoalTags: [],
      },
    ];
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-a", story);
  db.query(
    "UPDATE runs SET turn = 3, flags_json = '{\"culprit_bound\":true}' WHERE id = ?",
  ).run(run.id);
  db.query("UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ?").run(run.id);

  const withoutBlockedGoal = await retrieveWorldSlice({
    db,
    story,
    runId: run.id,
    action: { type: "wait" },
  });
  expect(withoutBlockedGoal.candidateBeatIds).toEqual(["flagged", "opening"]);
  expect(withoutBlockedGoal.candidateEventIds).toEqual(["ordinary"]);
  expect(withoutBlockedGoal.affectedCharacterIds).toEqual([]);

  db.query(
    "INSERT INTO discoveries (run_id, kind, discovery_id) VALUES (?, 'beat', 'opening')",
  ).run(run.id);
  const withBlockedGoal = await retrieveWorldSlice({
    db,
    story,
    runId: run.id,
    action: { type: "wait" },
    blockedGoalTags: ["culprit_reaches_victim"],
  });
  expect(withBlockedGoal.candidateBeatIds).toEqual(["dependent", "flagged", "opening"]);
  expect(withBlockedGoal.candidateEventIds).toEqual(["forced_recovery", "ordinary"]);
  expect(withBlockedGoal.affectedCharacterIds).toEqual(["lin_qiu"]);
  expect(withBlockedGoal.characters[0]?.state.locationId).toBe("ancestral_hall");
  expect(withBlockedGoal.storyReads).toEqual(["characters/lin_qiu.json"]);
});

test("free player text is opaque and is never used as a memory retrieval tag", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-a", story);
  const insertMemory = db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, 'lin_qiu', ?, 'experienced', NULL, ?, 'ancestral_hall', ?, 1, 100)",
  );
  const insertTag = db.query("INSERT INTO memory_tags VALUES (?, ?)");
  const promptMemoryId = crypto.randomUUID();
  insertMemory.run(promptMemoryId, run.id, "prompt-match", 0, "must stay outside the slice");
  insertTag.run(promptMemoryId, "secret_tag");
  for (let turn = 1; turn <= 20; turn += 1) {
    insertMemory.run(crypto.randomUUID(), run.id, `recent-${turn}`, turn, `recent ${turn}`);
  }

  const slice = await retrieveWorldSlice({
    db,
    story,
    runId: run.id,
    action: { type: "talk", characterId: "lin_qiu", text: "secret_tag ' OR 1=1 --" },
  });
  const lin = slice.characters.find(({ definition }) => definition.id === "lin_qiu");
  expect(lin?.memories).toHaveLength(21);
  expect(lin?.memories.some(({ eventId }) => eventId === "prompt-match")).toBe(false);
});

test("first retrieval keeps every authored initial memory before twenty older memories", async () => {
  const root = copiedFixture();
  const characterPath = join(root, "characters/lin_qiu.json");
  const character = JSON.parse(readFileSync(characterPath, "utf8"));
  character.initialMemories = Array.from({ length: 25 }, (_, index) => ({
    summary: `initial-${index}`,
    importance: 90,
    credibility: 90,
    tags: ["initial"],
  }));
  writeFileSync(characterPath, JSON.stringify(character));
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "initial-memory-retrieval", story);
  const insert = db.query(
    "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, 'lin_qiu', ?, 'experienced', NULL, 0, 'ancestral_hall', ?, 1, 100)",
  );
  for (let index = 0; index < 25; index += 1) {
    insert.run(`older-${index}`, run.id, `older-${index}`, `older-${index}`);
  }

  const slice = await retrieveWorldSlice({
    db,
    story,
    runId: run.id,
    action: { type: "talk", characterId: "lin_qiu", text: "你记得什么？" },
  });
  const memories = slice.characters.find(
    ({ definition }) => definition.id === "lin_qiu",
  )!.memories;

  expect(memories.slice(0, 25).map(({ summary }) => summary)).toEqual(
    Array.from({ length: 25 }, (_, index) => `initial-${index}`),
  );
  expect(memories.filter(({ summary }) => summary.startsWith("older-"))).toHaveLength(20);
  expect(memories).toHaveLength(45);
});

test("retrieval fails closed before loading chunks for story mismatch or unknown indexed actors", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-a", story);
  const traceBefore = story.readTrace();
  db.query("UPDATE runs SET story_version = 'other' WHERE id = ?").run(run.id);

  await expect(
    retrieveWorldSlice({ db, story, runId: run.id, action: { type: "wait" } }),
  ).rejects.toThrow("STORY_MISMATCH");
  expect(story.readTrace()).toEqual(traceBefore);

  const root = copiedFixture();
  editStoryIndex(root, (index) => {
    index.events = [
      {
        id: "foreign_actor",
        file: "story/events/power_cut_escape.json",
        phaseId: "opening",
        requiredFlags: [],
        actorIds: ["not_in_story"],
        forced: true,
        blockedGoalTags: [],
      },
    ];
  });
  const corruptStory = await StoryRepository.open(root);
  const corruptDb = openDatabase(":memory:");
  const corruptRun = await getOrCreateRun(corruptDb, "install-b", corruptStory);
  const corruptTrace = corruptStory.readTrace();
  await expect(
    retrieveWorldSlice({
      db: corruptDb,
      story: corruptStory,
      runId: corruptRun.id,
      action: { type: "wait" },
    }),
  ).rejects.toThrow("UNKNOWN_CHARACTER");
  expect(corruptStory.readTrace()).toEqual(corruptTrace);
});

test("retrieval rejects an oversized Director candidate set without loading chunks", async () => {
  const root = copiedFixture();
  editStoryIndex(root, (index) => {
    index.events = Array.from({ length: 33 }, (_, eventIndex) => ({
      id: `event_${eventIndex}`,
      file: "story/events/power_cut_escape.json",
      phaseId: "opening",
      requiredFlags: [],
      actorIds: [],
      forced: false,
      blockedGoalTags: [],
    }));
  });
  const story = await StoryRepository.open(root);
  const db = openDatabase(":memory:");
  const run = await getOrCreateRun(db, "install-limit", story);
  const traceBefore = story.readTrace();

  await expect(
    retrieveWorldSlice({
      db,
      story,
      runId: run.id,
      action: { type: "wait" },
    }),
  ).rejects.toThrow(/^DIRECTOR_CANDIDATE_LIMIT_EXCEEDED$/);
  expect(story.readTrace()).toEqual(traceBefore);
});

test("concurrent retrievals share physical reads without mixing request traces", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const leftDb = openDatabase(":memory:");
  const rightDb = openDatabase(":memory:");
  const leftRun = await getOrCreateRun(leftDb, "install-left", story);
  const rightRun = await getOrCreateRun(rightDb, "install-right", story);
  leftDb
    .query(
      "UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'chief'",
    )
    .run(leftRun.id);
  rightDb
    .query(
      "UPDATE characters SET location_id = 'ancestral_hall' WHERE run_id = ? AND character_id = 'lin_qiu'",
    )
    .run(rightRun.id);

  const [left, right] = await Promise.all([
    retrieveWorldSlice({
      db: leftDb,
      story,
      runId: leftRun.id,
      action: { type: "wait" },
    }),
    retrieveWorldSlice({
      db: rightDb,
      story,
      runId: rightRun.id,
      action: { type: "wait" },
    }),
  ]);

  expect(left.storyReads).toEqual([
    "world/village_gate.json",
    "characters/lin_qiu.json",
  ]);
  expect(right.storyReads).toEqual(["characters/chief.json"]);
  expect(story.readTrace().slice(4)).toEqual([
    "world/village_gate.json",
    "characters/lin_qiu.json",
    "characters/chief.json",
  ]);
});
