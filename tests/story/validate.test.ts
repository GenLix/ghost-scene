import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

test("fixture story has no diagnostics", async () => {
  expect(await validateStory("stories/fixture")).toEqual([]);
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
    "UNREACHABLE_ENDING",
  ]);
  expect(diagnostics.map(({ path }) => path)).toEqual([
    "assets/missing.svg",
    "story/index.json#endings/never/requiresBeatIds/missing-beat",
    "story/index.json#endings/never",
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
    { characterId: "chief", alternateBeatId: "opening", alternateEventId: "blocked_escape" },
  ]) {
    const root = copyFixture();
    const beatPath = join(root, "story/beats/opening.json");
    const beat = readJson(beatPath);
    beat.blockedActors = [blockedActor];
    writeFileSync(beatPath, JSON.stringify(beat));

    expect((await validateStory(root)).map(({ code }) => code)).toContain("INVALID_CHUNK");
  }
});

test("rejects a phone index reference when phone is disabled", async () => {
  const root = copyFixture();
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.capabilities.phone = { enabled: false, index: "phone/index.json" };
  writeFileSync(manifestPath, JSON.stringify(manifest));

  expect((await validateStory(root)).map(({ code }) => code)).toContain("PHONE_DISABLED_REFERENCE");
});

test("ignores development checkpoints during release validation", async () => {
  const root = copyFixture();
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  writeFileSync(join(root, "checkpoints/broken.json"), "{not-json");

  expect(await validateStory(root)).toEqual([]);
});

test("CLI reserves exit 2 for usage and prints nothing for a valid story", async () => {
  const missingRoot = Bun.spawn(["bun", "src/story/cli.ts"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const missingRootError = await new Response(missingRoot.stderr).text();
  expect(await missingRoot.exited).toBe(2);
  expect(missingRootError).toBe("usage: bun src/story/cli.ts <story-root>\n");

  const valid = Bun.spawn(["bun", "src/story/cli.ts", "stories/fixture"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const validOutput = await new Response(valid.stderr).text();
  expect(await valid.exited).toBe(0);
  expect(validOutput).toBe("");
});
