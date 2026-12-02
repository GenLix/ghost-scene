import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runObservationPlaythrough } from "../../scripts/observe-playthrough";

test("observation playthrough records readable markdown and JSONL diagnostics without aborting on errors", async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "ghost-observe-"));
  const result = await runObservationPlaythrough({
    storyRoot: "stories/ashen-frontier",
    outputDir,
    offline: true,
    seed: 42,
  });

  expect(result.observations.length).toBeGreaterThan(25);
  const md = readFileSync(result.latestMarkdownPath, "utf8");
  const jsonlLines = readFileSync(result.latestJsonlPath, "utf8")
    .trim()
    .split("\n");

  expect(jsonlLines).toHaveLength(result.observations.length);
  expect(md).toContain("Ghost Scene 自动观测报告");
  expect(md).toContain("松鹤");
  expect(md).toContain("Ground Truth");
  expect(md).toContain("全流程逐回合观测明细");
  expect(md).toContain("dawn_over_ashes");
});
