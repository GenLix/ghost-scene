import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runHoldoutObservation } from "../../scripts/observe-holdout";

test("frost-relay holdout playthrough runs 300+ turns with rich chitchat, tinkering, drop/retake, dual-NPC canaries, isolation, and zero-memory scripted NPC", async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "ghost-holdout-300-"));
  const result = await runHoldoutObservation({
    storyRoot: "stories/frost-relay",
    outputDir,
    offline: true,
    seed: 20261204,
  });

  expect(result.observations.length).toBeGreaterThanOrEqual(300);
  const errors = result.observations.filter((o) => o.error !== undefined);
  expect(errors).toEqual([]);

  const switchboard = result.observations.find((o) => o.stepId === "scene-use-switchboard");
  expect(switchboard?.modelExchanges.filter((call) => call.purpose === "npc")).toEqual([]);
  for (const id of ["chief_gu", "engineer_shen"]) {
    const recorded = switchboard?.metrics?.memoryIdsByCharacter[id];
    expect(recorded?.some((memory) => memory.endsWith(`:root:memory:${id}`))).toBe(true);
  }
  expect(switchboard?.signals).toContain("✅ 固定机关操作由同场角色静默目击");

  const chitchatCount = result.observations.filter((o) => o.category === "chitchat").length;
  const tinkeringCount = result.observations.filter((o) => o.category === "tinkering").length;
  expect(chitchatCount).toBeGreaterThanOrEqual(8);
  expect(tinkeringCount).toBeGreaterThanOrEqual(15);

  const finalObs = result.observations[result.observations.length - 1]!;
  // Scripted quartermaster must retain strictly 0 memories after 300+ turns
  expect(finalObs.memoryCountsByCharacter.clerk_lin?.active).toBe(0);
  expect(finalObs.memoryCountsByCharacter.clerk_lin?.archived).toBe(0);

  // All three roaming AI NPCs must preserve pinned L0 memories and bounded reflections after 300+ turns
  for (const [id, expectedPinned] of [
    ["chief_gu", 3],
    ["mechanic_chen", 2],
    ["engineer_shen", 2],
  ] as const) {
    const counts = finalObs.memoryCountsByCharacter[id];
    expect(counts?.pinned).toBeGreaterThanOrEqual(expectedPinned);
    expect(counts?.archived).toBeGreaterThan(50);
    expect(counts?.reflections).toBeGreaterThanOrEqual(1);
    expect(counts?.reflections).toBeLessThanOrEqual(4);
  }

  const md = readFileSync(result.latestMarkdownPath, "utf8");
  const jsonlLines = readFileSync(result.latestJsonlPath, "utf8")
    .trim()
    .split("\n");

  expect(jsonlLines).toHaveLength(result.observations.length);
  expect(md).toContain("300+ 回合");
  expect(md).toContain("霜岭电报站");
  expect(md).toContain("白桦七号");
  expect(md).toContain("铁轨三段");
  expect(md).toContain("Drop 动态 Ground Truth 准确");
  expect(md).toContain("mode=call");
  expect(md).toContain("功能型 NPC 记忆库保持 0 行开销");
  expect(md).toContain("导演编排 NPC 间互动次数");
  expect(md).not.toContain("| 导演编排 NPC 间互动次数 | 0 次");
  expect(md).toContain("signal_restored");
  expect(
    result.observations
      .flatMap((o) => o.signals)
      .filter((s) => s.startsWith("❌") || s.startsWith("⚠️")),
  ).toEqual([]);
});
