import { expect, test } from "bun:test";

const harness = new URL("../scripts/check-harness.sh", import.meta.url).pathname;

test("compiler is installed for a clean checkout", async () => {
  const packageJson = await Bun.file("package.json").json();

  expect(packageJson.devDependencies.typescript).toBeDefined();
});

async function makeProject(importPath: string): Promise<string> {
  const root = await Bun.$`mktemp -d`.text();
  const project = root.trim();
  await Bun.write(`${project}/AGENTS.md`, "");
  await Bun.write(`${project}/ARCHITECTURE.md`, "");
  await Bun.write(
    `${project}/docs/superpowers/specs/2026-07-29-interactive-horror-game-framework-design.md`,
    "",
  );
  await Bun.write(
    `${project}/docs/superpowers/plans/2026-07-30-game-framework-foundation.md`,
    "",
  );
  await Bun.write(`${project}/scripts/check.sh`, "");
  await Bun.write(`${project}/src/runtime-harness/.gitkeep`, "");
  await Bun.write(`${project}/src/entry.ts`, `import value from \"${importPath}\";\n`);
  return project;
}

test.each([
  "../tests/fixtures/world",
  "../checkpoints/recovery",
  "../validation-artifacts/report",
])("Harness rejects production imports from %s", async (importPath) => {
  const project = await makeProject(importPath);
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("production code imports development artifacts");
});
