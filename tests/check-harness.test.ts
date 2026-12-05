import { expect, test } from "bun:test";
import { realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname } from "node:path";

const harness = new URL("../scripts/check-harness.sh", import.meta.url).pathname;

test("compiler is installed for a clean checkout", async () => {
  const packageJson = await Bun.file("package.json").json();

  expect(packageJson.devDependencies.typescript).toBeDefined();
});

async function makeProject(source: string, entry = "entry.ts"): Promise<string> {
  const root = await Bun.$`mktemp -d`.text();
  const project = root.trim();
  await Bun.write(`${project}/AGENTS.md`, "");
  await Bun.write(`${project}/scripts/check.sh`, "");
  await Bun.write(`${project}/src/runtime-harness/.gitkeep`, "");
  await Bun.write(`${project}/src/${entry}`, source);
  return project;
}

test("Harness rejects uppercase executable source extensions without rg", async () => {
  const project = await makeProject(
    `import value from "../scripts/private";\nvoid value;\n`,
    "entry.TS",
  );
  const result = Bun.spawnSync(["bash", harness], {
    cwd: project,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(
    "src/entry.TS:1:19 ../scripts/private",
  );
});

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
    "../ScRiPtS/mixed-case",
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
      `import mixed from "${importPaths[9]}";`,
      `import windows from "..\\\\TeStS\\\\windows";`,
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
  const output = result.stdout.toString();
  expect(
    [...importPaths, "..\\TeStS\\windows"].filter(
      (importPath) => !output.includes(importPath),
    ),
  ).toEqual([]);
});

test("Harness rejects an APFS-compatible long-s path segment", async () => {
  const specifier = "../ſcripts/check-import-boundaries";
  expect(realpathSync(new URL(`${specifier}.ts`, import.meta.url))).toBe(
    realpathSync(
      new URL("../scripts/check-import-boundaries.ts", import.meta.url),
    ),
  );
  const project = await makeProject(`import checker from "${specifier}";\n`);
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(specifier);
  expect(result.stderr.toString()).toContain(
    "production code imports development artifacts",
  );
});

test("Harness allows APFS-distinct Unicode segments that Bun can import", async () => {
  const project = await makeProject(
    [
      `import fullwidth from "../ｓｃｒｉｐｔｓ/module";`,
      `import dotless from "../scrıpts/module";`,
      `if (fullwidth !== "fullwidth" || dotless !== "dotless") throw new Error();`,
    ].join("\n"),
  );
  await Bun.write(
    `${project}/ｓｃｒｉｐｔｓ/module.ts`,
    `export default "fullwidth";\n`,
  );
  await Bun.write(
    `${project}/scrıpts/module.ts`,
    `export default "dotless";\n`,
  );

  expect(realpathSync(`${project}/ｓｃｒｉｐｔｓ`)).not.toBe(
    realpathSync(`${project}/scripts`),
  );
  expect(realpathSync(`${project}/scrıpts`)).not.toBe(
    realpathSync(`${project}/scripts`),
  );
  const imported = Bun.spawnSync(
    [process.execPath, `${project}/src/entry.ts`],
    { cwd: project },
  );
  expect(imported.exitCode).toBe(0);

  const result = Bun.spawnSync(["bash", harness], { cwd: project });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
});

test("Harness rejects a production source-file symlink without following it", async () => {
  const project = await makeProject("");
  await Bun.write(`${project}/outside.txt`, "not source code");
  symlinkSync("../outside.txt", `${project}/src/link.txt`);
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe(
    "src/link.txt: symbolic link is not allowed\n",
  );
  expect(result.stderr.toString()).toContain(
    "production code imports development artifacts",
  );
});

test("Harness rejects a production directory symlink without following it", async () => {
  const project = await makeProject("");
  await Bun.write(`${project}/outside/entry.ts`, "export {};\n");
  symlinkSync("../outside", `${project}/src/link-dir`, "dir");
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe(
    "src/link-dir: symbolic link is not allowed\n",
  );
  expect(result.stderr.toString()).toContain(
    "production code imports development artifacts",
  );
});

test("Harness rejects a symlink used as a production root", async () => {
  const project = await makeProject("");
  rmSync(`${project}/src`, { recursive: true });
  await Bun.write(
    `${project}/outside-src/runtime-harness/.gitkeep`,
    "",
  );
  await Bun.write(`${project}/outside-src/entry.ts`, "export {};\n");
  symlinkSync("outside-src", `${project}/src`, "dir");
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe(
    "src: symbolic link is not allowed\n",
  );
  expect(result.stderr.toString()).toContain(
    "production code imports development artifacts",
  );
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

test("Harness rejects executable TypeScript or JavaScript files inside stories/", async () => {
  const project = await makeProject("export {};\n");
  await Bun.write(`${project}/stories/bad-pack/hook.ts`, "export const x = 1;\n");
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(
    "stories/bad-pack/hook.ts: executable code is not allowed in story packs",
  );
});

test("Harness rejects src/core importing runtime-harness, ai, api, or server", async () => {
  const project = await makeProject("export {};\n");
  await Bun.write(
    `${project}/src/core/bad.ts`,
    [
      `import { runTurn } from "../runtime-harness/run-turn";`,
      `import { callJson } from "../ai/call-json";`,
      `import { toGameView } from "../api/view";`,
      `import { createHandler } from "../server";`,
      `void [runTurn, callJson, toGameView, createHandler];`,
    ].join("\n"),
  );
  const result = Bun.spawnSync(["bash", harness], { cwd: project });

  expect(result.exitCode).toBe(1);
  const out = result.stdout.toString();
  expect(out).toContain("../runtime-harness/run-turn");
  expect(out).toContain("../ai/call-json");
  expect(out).toContain("../api/view");
  expect(out).toContain("../server");
});

test("Harness rejects web importing src implementation modules outside src/contracts", async () => {
  const project = await makeProject("export {};\n");
  await Bun.write(`${project}/src/contracts.ts`, "export type X = string;\n");
  await Bun.write(
    `${project}/web/src/ok.ts`,
    `import type { X } from "../../src/contracts";\nexport type Y = X;\n`,
  );
  expect(Bun.spawnSync(["bash", harness], { cwd: project }).exitCode).toBe(0);

  await Bun.write(
    `${project}/web/src/bad.ts`,
    `import { createHandler } from "../../src/server";\nvoid createHandler;\n`,
  );
  const result = Bun.spawnSync(["bash", harness], { cwd: project });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("../../src/server");
});
