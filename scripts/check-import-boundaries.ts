import { lstat, readdir } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

import { API } from "typescript/unstable/async";
import type { Node, SourceFile } from "typescript/unstable/ast";
import {
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/unstable/ast/is";

const forbiddenSegments = new Set([
  "scripts",
  "tests",
  "fixtures",
  "checkpoints",
  "validation-artifacts",
  "validation_artifacts",
  "validation artifacts",
]);
const coreForbiddenTargets = new Set([
  "runtime-harness",
  "ai",
  "api",
  "server",
]);
const sourceExtension = /\.[cm]?[jt]sx?$/i;

interface Diagnostic {
  file: string;
  line: number;
  column: number;
  specifier: string;
}

async function scanSources(
  path: string,
  files: string[],
  symlinks: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  entries.sort((left, right) => compareText(left.name, right.name));
  for (const entry of entries) {
    const child = resolve(path, entry.name);
    if (entry.isSymbolicLink()) symlinks.push(child);
    else if (entry.isDirectory()) await scanSources(child, files, symlinks);
    else if (entry.isFile() && sourceExtension.test(entry.name)) files.push(child);
  }
}

function forbidden(specifier: string): boolean {
  return specifier
    .split(/[\\/]/)
    .some((segment) =>
      forbiddenSegments.has(segment.toLowerCase().replaceAll("ſ", "s")),
    );
}

function violatesLayerBoundary(
  cwd: string,
  file: string,
  specifier: string,
): boolean {
  if (!specifier.startsWith(".")) return false;
  const normalizedSpecifier = specifier.replaceAll("\\", "/");
  const relFile = relative(cwd, file).replaceAll("\\", "/");
  const resolvedTarget = relative(
    cwd,
    resolve(dirname(file), normalizedSpecifier),
  )
    .replaceAll("\\", "/")
    .replace(sourceExtension, "");

  // src/core/* must remain pure deterministic logic (never import runtime-harness, ai, api, or server)
  if (relFile.startsWith("src/core/") && resolvedTarget.startsWith("src/")) {
    const firstSegment = resolvedTarget.slice("src/".length).split("/")[0] ?? "";
    if (coreForbiddenTargets.has(firstSegment)) return true;
  }

  // web/* may only import shared type contracts from src/contracts
  if (relFile.startsWith("web/") && resolvedTarget.startsWith("src/")) {
    if (resolvedTarget !== "src/contracts") return true;
  }

  return false;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function literalRequireSpecifiers(source: SourceFile): Node[] {
  const result: Node[] = [];
  const visit = (node: Node): void => {
    if (
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      (isStringLiteral(node.arguments[0]!) ||
        isNoSubstitutionTemplateLiteral(node.arguments[0]!))
    ) {
      result.push(node.arguments[0]!);
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return result;
}

function specifierText(node: Node): string | undefined {
  return isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined;
}

const rawArgs = process.argv.slice(2);
const noCodeRoots: string[] = [];
const sourceRoots: string[] = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--no-code-dir" && i + 1 < rawArgs.length) {
    noCodeRoots.push(resolve(rawArgs[i + 1]!));
    i += 1;
  } else {
    sourceRoots.push(resolve(rawArgs[i]!));
  }
}
noCodeRoots.sort(compareText);
sourceRoots.sort(compareText);

const files: string[] = [];
const symlinks: string[] = [];
const forbiddenCodeFiles: string[] = [];

for (const root of noCodeRoots) {
  try {
    if ((await lstat(root)).isSymbolicLink()) {
      symlinks.push(root);
      continue;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    throw error;
  }
  await scanSources(root, forbiddenCodeFiles, symlinks);
}

for (const root of sourceRoots) {
  try {
    if ((await lstat(root)).isSymbolicLink()) {
      symlinks.push(root);
      continue;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    throw error;
  }
  await scanSources(root, files, symlinks);
}

files.sort(compareText);
symlinks.sort(compareText);
forbiddenCodeFiles.sort(compareText);

for (const path of symlinks) {
  console.log(`${relative(process.cwd(), path)}: symbolic link is not allowed`);
}
for (const path of forbiddenCodeFiles) {
  console.log(
    `${relative(process.cwd(), path)}: executable code is not allowed in story packs`,
  );
}
if (symlinks.length > 0 || forbiddenCodeFiles.length > 0) process.exit(1);
if (files.length === 0) process.exit(0);

const cwd = process.cwd();
const api = new API({ cwd });
const diagnostics: Diagnostic[] = [];
const seen = new Set<string>();
let snapshot;
try {
  snapshot = await api.updateSnapshot({ openFiles: files });
  for (const file of files) {
    const project = await snapshot.getDefaultProjectForFile(file);
    const source = await project?.program.getSourceFile(file);
    if (!source) throw new Error(`unable to parse ${file}`);
    for (const node of [...source.imports, ...literalRequireSpecifiers(source)]) {
      const specifier = specifierText(node);
      if (
        specifier === undefined ||
        (!forbidden(specifier) && !violatesLayerBoundary(cwd, file, specifier))
      ) {
        continue;
      }
      const key = `${file}\0${node.pos}\0${specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      diagnostics.push({
        file: relative(cwd, file),
        line: position.line + 1,
        column: position.character + 1,
        specifier,
      });
    }
  }
} finally {
  await snapshot?.dispose();
  await api.close();
}

diagnostics.sort(
  (left, right) =>
    compareText(left.file, right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    compareText(left.specifier, right.specifier),
);
for (const item of diagnostics) {
  console.log(`${item.file}:${item.line}:${item.column} ${item.specifier}`);
}
if (diagnostics.length > 0) process.exit(1);
