import { lstat, readdir } from "node:fs/promises";
import { relative, resolve } from "node:path";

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
const sourceExtension = /\.[cm]?[jt]sx?$/;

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
      forbiddenSegments.has(
        segment.replace(/[A-Z]/g, (letter) =>
          String.fromCharCode(letter.charCodeAt(0) + 32),
        ),
      ),
    );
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

const files: string[] = [];
const symlinks: string[] = [];
for (const root of process.argv
  .slice(2)
  .map((path) => resolve(path))
  .sort(compareText)) {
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
for (const path of symlinks) {
  console.log(`${relative(process.cwd(), path)}: symbolic link is not allowed`);
}
if (symlinks.length > 0) process.exit(1);
if (files.length === 0) process.exit(0);

const api = new API({ cwd: process.cwd() });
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
      if (specifier === undefined || !forbidden(specifier)) continue;
      const key = `${file}\0${node.pos}\0${specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      diagnostics.push({
        file: relative(process.cwd(), file),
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
