import { expect, test } from "bun:test";
import { dirname } from "node:path";

const harness = new URL("../scripts/check-harness.sh", import.meta.url).pathname;

test("compiler is installed for a clean checkout", async () => {
  const packageJson = await Bun.file("package.json").json();

  expect(packageJson.devDependencies.typescript).toBeDefined();
});

async function makeProject(source: string): Promise<string> {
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
  await Bun.write(`${project}/src/entry.ts`, source);
  return project;
}

test("Harness rejects every static and runtime import form without rg", async () => {
  const importPaths = [
    "../scripts/default",
    "../tests/named",
    "../fixtures/type",
    "../checkpoints/side-effect",
    "../validation-artifacts/dynamic",
    "../scripts/exported",
    "../tests/import-equals",
    "../fixtures/required",
    "../checkpoints/required-template",
  ];
  const project = await makeProject(
    [
      `import value from "${importPaths[0]}";`,
      `import { named } from "${importPaths[1]}";`,
      `import type { Shape } from "${importPaths[2]}";`,
      `import "${importPaths[3]}";`,
      `void import("${importPaths[4]}");`,
      `export { value } from "${importPaths[5]}";`,
      `import legacy = require("${importPaths[6]}");`,
      `require("${importPaths[7]}");`,
      `require(\`${importPaths[8]}\`);`,
    ].join("\n"),
  );
  const result = Bun.spawnSync(["bash", harness], {
    cwd: project,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("production code imports development artifacts");
  for (const importPath of importPaths) {
    expect(result.stdout.toString()).toContain(importPath);
  }
});

test("Harness allows comments, strings, templates, non-segment names, and dynamic require", async () => {
  const project = await makeProject(
    [
      `// import value from "../scripts/comment";`,
      `const ordinary = "../tests/string";`,
      "const template = `../fixtures/template`;",
      `import contest from "../contests/entry";`,
      `import helper from "../scripts-helper/tool";`,
      `const moduleName = "../checkpoints/dynamic";`,
      `require(moduleName);`,
      `loader.require("../validation-artifacts/property");`,
    ].join("\n"),
  );
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
});

test("Harness diagnostics are sorted deterministically", async () => {
  const project = await makeProject(
    `import value from "../tests/z";\nimport other from "../scripts/a";\n`,
  );
  await Bun.write(
    `${project}/web/z.ts`,
    `export { value } from "../fixtures/z";\n`,
  );
  await Bun.write(
    `${project}/web/Z-first.ts`,
    `export { value } from "../fixtures/Z";\n`,
  );
  await Bun.write(
    `${project}/web/a-second.ts`,
    `export { value } from "../fixtures/a";\n`,
  );
  await Bun.write(
    `${project}/web/é.ts`,
    `export { value } from "../fixtures/é";\n`,
  );
  await Bun.write(
    `${project}/web/中.ts`,
    `export { value } from "../fixtures/中";\n`,
  );
  const first = Bun.spawnSync(["bash", harness], { cwd: project });
  const second = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(first.exitCode).toBe(1);
  expect(first.stdout.toString()).toBe(second.stdout.toString());
  expect(first.stdout.toString().trim().split("\n")).toEqual([
    `src/entry.ts:1:19 ../tests/z`,
    `src/entry.ts:2:19 ../scripts/a`,
    `web/Z-first.ts:1:23 ../fixtures/Z`,
    `web/a-second.ts:1:23 ../fixtures/a`,
    `web/z.ts:1:23 ../fixtures/z`,
    `web/é.ts:1:23 ../fixtures/é`,
    `web/中.ts:1:23 ../fixtures/中`,
  ]);
});
