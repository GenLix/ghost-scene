import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { z } from "zod";

export class StoryPathError extends Error {
  readonly code = "INVALID_STORY_PATH";
}

export async function resolveStoryPath(root: string, path: string): Promise<string> {
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(absoluteRoot, path);
  if (isAbsolute(path) || relative(absoluteRoot, absolutePath) !== path) {
    throw new StoryPathError(`invalid story path: ${path}`);
  }

  const resolvedRoot = await realpath(absoluteRoot);
  const resolvedPath = await realpath(absolutePath);
  if (
    resolvedPath !== resolvedRoot &&
    !resolvedPath.startsWith(`${resolvedRoot}${sep}`)
  ) {
    throw new StoryPathError(`invalid story path: ${path}`);
  }
  return resolvedPath;
}

export async function readStoryJson(root: string, path: string): Promise<unknown>;
export async function readStoryJson<T>(
  root: string,
  path: string,
  schema: z.ZodType<T>,
): Promise<T>;
export async function readStoryJson<T>(
  root: string,
  path: string,
  schema?: z.ZodType<T>,
): Promise<T | unknown> {
  if (path.split(/[\\/]/).includes("checkpoints")) {
    throw new StoryPathError(`invalid story path: ${path}`);
  }
  const resolvedPath = await resolveStoryPath(root, path);
  const resolvedRoot = await realpath(resolve(root));
  if (relative(resolvedRoot, resolvedPath).split(sep).includes("checkpoints")) {
    throw new StoryPathError(`invalid story path: ${path}`);
  }
  const value: unknown = JSON.parse(await Bun.file(resolvedPath).text());
  return schema ? schema.parse(value) : value;
}
