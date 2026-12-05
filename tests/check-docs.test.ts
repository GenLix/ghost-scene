import { expect, test } from "bun:test";

const checkDocsScript = new URL("../scripts/check-docs.ts", import.meta.url).pathname;

async function makeDocProject(): Promise<string> {
  const root = (await Bun.$`mktemp -d`.text()).trim();
  await Bun.write(`${root}/LICENSE`, "Apache-2.0\n");
  await Bun.write(`${root}/AGENTS.md`, "# Contract\n");
  await Bun.write(`${root}/README.md`, "# Demo\n\n[Chinese](README_zh-CN.md)\n![UI](docs/assets/ui.png)\n[Web](https://example.com)\n");
  await Bun.write(`${root}/README_zh-CN.md`, "# 示例\n\n[English](README.md#demo)\n");
  await Bun.write(`${root}/docs/assets/ui.png`, "png");
  return root;
}

test("check-docs passes on clean docs with valid relative links and required entrypoints", async () => {
  const project = await makeDocProject();
  const result = Bun.spawnSync([process.execPath, checkDocsScript], { cwd: project });

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("");
});

test("check-docs rejects broken relative markdown and image links", async () => {
  const project = await makeDocProject();
  await Bun.write(
    `${project}/README.md`,
    "# Demo\n\n[Missing](docs/missing.md)\n![Broken](docs/assets/nope.png)\n",
  );
  const result = Bun.spawnSync([process.execPath, checkDocsScript], { cwd: project });

  expect(result.exitCode).toBe(1);
  const out = result.stdout.toString();
  expect(out).toContain("README.md: broken link -> docs/missing.md");
  expect(out).toContain("README.md: broken link -> docs/assets/nope.png");
});

test("check-docs rejects stale process-residue docs under docs/superpowers", async () => {
  const project = await makeDocProject();
  await Bun.write(
    `${project}/docs/superpowers/plans/2026-01-01-old-plan.md`,
    "# Old Plan\n",
  );
  const result = Bun.spawnSync([process.execPath, checkDocsScript], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(
    "docs/superpowers/plans/2026-01-01-old-plan.md: stale process-residue doc is not allowed",
  );
});

test("check-docs rejects missing protected entrypoints", async () => {
  const project = await makeDocProject();
  await Bun.$`rm ${project}/LICENSE`.quiet();
  const result = Bun.spawnSync([process.execPath, checkDocsScript], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("LICENSE: required file is missing");
});
