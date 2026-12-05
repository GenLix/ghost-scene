import { access, readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

const REQUIRED_FILES = [
  "LICENSE",
  "AGENTS.md",
  "README.md",
  "README_zh-CN.md",
];

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "data",
  "test-results",
  "playwright-report",
  ".worktrees",
]);

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function collectMarkdownFiles(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  entries.sort((a, b) => compareText(a.name, b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await collectMarkdownFiles(resolve(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(resolve(dir, entry.name));
    }
  }
}

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "");
}

function extractLocalLinkTargets(markdown: string): string[] {
  const cleaned = stripFencedCodeBlocks(markdown);
  const targets: string[] = [];
  const pattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of cleaned.matchAll(pattern)) {
    const raw = match[1]!.trim();
    if (
      !raw ||
      raw.startsWith("#") ||
      raw.startsWith("http://") ||
      raw.startsWith("https://") ||
      raw.startsWith("mailto:")
    ) {
      continue;
    }
    targets.push(raw);
  }
  return targets;
}

const cwd = process.cwd();
const errors: string[] = [];

for (const req of REQUIRED_FILES) {
  if (!(await exists(resolve(cwd, req)))) {
    errors.push(`${req}: required file is missing`);
  }
}

const markdownFiles: string[] = [];
await collectMarkdownFiles(cwd, markdownFiles);
markdownFiles.sort(compareText);

for (const file of markdownFiles) {
  const rel = relative(cwd, file).replaceAll("\\", "/");
  if (
    rel.startsWith("docs/superpowers/plans/") ||
    rel.startsWith("docs/superpowers/specs/")
  ) {
    errors.push(`${rel}: stale process-residue doc is not allowed`);
  }
  const content = await readFile(file, "utf8");
  for (const rawTarget of extractLocalLinkTargets(content)) {
    const targetPath = decodeURIComponent(rawTarget.split("#")[0]!.split("?")[0]!);
    if (!targetPath) continue;
    const resolved = resolve(dirname(file), targetPath);
    if (!(await exists(resolved))) {
      errors.push(`${rel}: broken link -> ${rawTarget}`);
    }
  }
}

errors.sort(compareText);
for (const error of errors) {
  console.log(error);
}
if (errors.length > 0) process.exit(1);
