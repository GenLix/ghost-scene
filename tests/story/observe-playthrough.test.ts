import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runObservationPlaythrough } from "../../scripts/observe-playthrough";

test("observation playthrough runs 200+ turns and verifies V3 memory, isolation, scripted NPC, and schedule diagnostics", async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "ghost-observe-v3-"));
  const result = await runObservationPlaythrough({
    storyRoot: "stories/ashen-frontier",
    outputDir,
    offline: true,
    seed: 42,
  });

  expect(result.observations.length).toBeGreaterThanOrEqual(200);
  const errors = result.observations.filter((o) => o.error !== undefined);
  expect(errors).toEqual([]);

  const finalObs = result.observations[result.observations.length - 1]!;
  // Scripted shopkeeper must keep strictly 0 memories after 200+ turns
  expect(finalObs.memoryCountsByCharacter.merchant_chen?.active).toBe(0);
  expect(finalObs.memoryCountsByCharacter.merchant_chen?.archived).toBe(0);
  // AI NPCs must preserve pinned L0 memories and produce bounded reflections after 200+ turns
  expect(finalObs.memoryCountsByCharacter.su_wan?.pinned).toBeGreaterThanOrEqual(3);
  expect(finalObs.memoryCountsByCharacter.su_wan?.archived).toBeGreaterThan(0);
  expect(finalObs.memoryCountsByCharacter.su_wan?.reflections).toBeGreaterThanOrEqual(1);
  expect(finalObs.memoryCountsByCharacter.su_wan?.reflections).toBeLessThanOrEqual(4);

  const md = readFileSync(result.latestMarkdownPath, "utf8");
  const jsonlLines = readFileSync(result.latestJsonlPath, "utf8")
    .trim()
    .split("\n");

  expect(jsonlLines).toHaveLength(result.observations.length);
  expect(md).toContain("200+ 回合压力测试");
  expect(md).toContain("松鹤");
  expect(md).toContain("Ground Truth");
  expect(md).toContain("功能型 NPC 记忆库保持 0 行开销");
  expect(md).toContain("远程传音空间防错觉");
  expect(md).toContain("dawn_over_ashes");
  expect(
    result.observations
      .flatMap((o) => o.signals)
      .filter((s) => s.startsWith("❌") || s.startsWith("⚠️")),
  ).toEqual([]);
});
