import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runHoldoutObservation } from "../../scripts/observe-holdout";

test("frost-relay holdout playthrough runs 200+ turns with drop/retake, dual-NPC canaries, isolation, and zero-memory scripted NPC", async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "ghost-holdout-"));
  const result = await runHoldoutObservation({
    storyRoot: "stories/frost-relay",
    outputDir,
    offline: true,
    seed: 20261204,
  });

  expect(result.observations.length).toBeGreaterThanOrEqual(200);
  const errors = result.observations.filter((o) => o.error !== undefined);
  expect(errors).toEqual([]);

  const finalObs = result.observations[result.observations.length - 1]!;
  // Scripted quartermaster must retain strictly 0 memories after 200+ turns
  expect(finalObs.memoryCountsByCharacter.clerk_lin?.active).toBe(0);
  expect(finalObs.memoryCountsByCharacter.clerk_lin?.archived).toBe(0);

  // Dual AI NPCs must preserve pinned L0 memories and bounded reflections after 200+ turns
  expect(finalObs.memoryCountsByCharacter.chief_gu?.pinned).toBeGreaterThanOrEqual(3);
  expect(finalObs.memoryCountsByCharacter.chief_gu?.archived).toBeGreaterThan(0);
  expect(finalObs.memoryCountsByCharacter.chief_gu?.reflections).toBeGreaterThanOrEqual(1);
  expect(finalObs.memoryCountsByCharacter.chief_gu?.reflections).toBeLessThanOrEqual(4);

  expect(finalObs.memoryCountsByCharacter.engineer_shen?.pinned).toBeGreaterThanOrEqual(2);
  expect(finalObs.memoryCountsByCharacter.engineer_shen?.archived).toBeGreaterThan(0);
  expect(finalObs.memoryCountsByCharacter.engineer_shen?.reflections).toBeLessThanOrEqual(4);

  const md = readFileSync(result.latestMarkdownPath, "utf8");
  const jsonlLines = readFileSync(result.latestJsonlPath, "utf8")
    .trim()
    .split("\n");

  expect(jsonlLines).toHaveLength(result.observations.length);
  expect(md).toContain("霜岭电报站");
  expect(md).toContain("白桦七号");
  expect(md).toContain("铁轨三段");
  expect(md).toContain("Drop 动态 Ground Truth 准确");
  expect(md).toContain("mode=call");
  expect(md).toContain("功能型 NPC 记忆库保持 0 行开销");
  expect(md).toContain("signal_restored");
  expect(
    result.observations
      .flatMap((o) => o.signals)
      .filter((s) => s.startsWith("❌") || s.startsWith("⚠️")),
  ).toEqual([]);
});
