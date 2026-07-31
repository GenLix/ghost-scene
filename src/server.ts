import { dirname, isAbsolute, relative, resolve } from "node:path";
import { mkdir, realpath, stat } from "node:fs/promises";
import { z } from "zod";

import type { JsonModel, ModelRequest } from "./ai/call-json";
import { toGameView, toPhoneView } from "./api/view";
import type { PlayerAction } from "./contracts";
import { runTurn } from "./runtime-harness/run-turn";
import { openDatabase, type Database } from "./store/database";
import {
  getOrCreateRun,
  loadRun,
  restartRun,
} from "./store/runs";
import { StoryRepository } from "./story/repository";

const MAX_BODY_BYTES = 16 * 1024;
const Id = z.string().min(1).max(128);
const Text = z.string().max(16 * 1024);
const PlayerActionSchema: z.ZodType<PlayerAction> = z.discriminatedUnion(
  "type",
  [
    z.object({ type: z.literal("move"), to: Id }).strict(),
    z.object({ type: z.literal("wait") }).strict(),
    z
      .object({
        type: z.literal("talk"),
        characterId: Id,
        text: Text,
      })
      .strict(),
    z.object({ type: z.literal("inspect"), targetId: Id }).strict(),
    z.object({ type: z.literal("take"), itemId: Id }).strict(),
    z.object({ type: z.literal("drop"), itemId: Id }).strict(),
    z
      .object({
        type: z.literal("use"),
        itemId: Id,
        targetId: Id.optional(),
      })
      .strict(),
    z.object({ type: z.literal("phone.search"), query: Text }).strict(),
    z.object({ type: z.literal("phone.call"), characterId: Id }).strict(),
    z
      .object({
        type: z.literal("phone.message"),
        characterId: Id,
        text: Text,
      })
      .strict(),
  ],
);
const TurnRequestSchema = z
  .object({
    runId: z.string().uuid(),
    requestId: z.string().uuid(),
    action: PlayerActionSchema,
  })
  .strict();
const InstallationIdSchema = z.string().uuid();
const JsonMediaType =
  /^[ \t]*application\/json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8")[ \t]*)?$/i;

const ruleErrors = new Set([
  "UNKNOWN_OR_UNREACHABLE_LOCATION",
  "CHARACTER_NOT_PRESENT",
  "TARGET_NOT_ACCESSIBLE",
  "ITEM_NOT_VISIBLE",
  "ITEM_NOT_TAKEABLE",
  "ITEM_NOT_IN_INVENTORY",
  "ITEM_NOT_DROPPABLE",
  "ITEM_NOT_USABLE",
  "USE_TARGET_NOT_AUTHORED",
  "USE_TARGET_NOT_ACCESSIBLE",
  "PHONE_UNAVAILABLE",
  "PHONE_BROWSER_UNAVAILABLE",
  "EMPTY_SEARCH_QUERY",
  "SEARCH_QUERY_TOO_LONG",
  "CHARACTER_NOT_CALLABLE",
  "CHARACTER_NOT_MESSAGEABLE",
]);

function errorResponse(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "METHOD_NOT_ALLOWED" }), {
    status: 405,
    headers: {
      "content-type": "application/json",
      allow,
    },
  });
}

async function staticResponse(
  request: Request,
  root: string,
): Promise<Response> {
  if (request.method !== "GET") return errorResponse("NOT_FOUND", 404);
  let requested: string;
  try {
    requested = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return errorResponse("NOT_FOUND", 404);
  }
  const candidate = resolve(
    root,
    requested === "/" ? "index.html" : requested.slice(1),
  );
  try {
    const [canonicalRoot, canonicalFile] = await Promise.all([
      realpath(root),
      realpath(candidate),
    ]);
    const contained = relative(canonicalRoot, canonicalFile);
    if (
      contained === "" ||
      contained.startsWith("..") ||
      isAbsolute(contained) ||
      !(await stat(canonicalFile)).isFile()
    ) {
      return errorResponse("NOT_FOUND", 404);
    }
    return new Response(Bun.file(canonicalFile));
  } catch {
    return errorResponse("NOT_FOUND", 404);
  }
}

function installationId(request: Request): string {
  const value = request.headers.get("x-installation-id");
  if (value === null) throw new Error("MISSING_INSTALLATION_ID");
  if (!InstallationIdSchema.safeParse(value).success) {
    throw new Error("INVALID_INSTALLATION_ID");
  }
  return value;
}

function requestedRunId(url: URL): string {
  const entries = [...url.searchParams.entries()];
  if (
    entries.length !== 1 ||
    entries[0]![0] !== "runId" ||
    !InstallationIdSchema.safeParse(entries[0]![1]).success
  ) {
    throw new Error("INVALID_REQUEST");
  }
  return entries[0]![1];
}

async function readBody(request: Request): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    throw new Error("REQUEST_BODY_TOO_LARGE");
  }
  if (request.body === null) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("REQUEST_BODY_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function turnRequest(request: Request): Promise<z.infer<typeof TurnRequestSchema>> {
  if (!JsonMediaType.test(request.headers.get("content-type") ?? "")) {
    throw new Error("UNSUPPORTED_MEDIA_TYPE");
  }
  const bytes = await readBody(request);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("INVALID_JSON");
  }
  const parsed = TurnRequestSchema.safeParse(value);
  if (!parsed.success) throw new Error("INVALID_REQUEST");
  return parsed.data;
}

function publicError(error: unknown): Response {
  const code = error instanceof Error ? error.message : "";
  if (code === "UNSUPPORTED_MEDIA_TYPE") {
    return errorResponse(code, 415);
  }
  if (
    code === "MISSING_INSTALLATION_ID" ||
    code === "INVALID_INSTALLATION_ID" ||
    code === "INVALID_JSON" ||
    code === "INVALID_REQUEST" ||
    code === "RESTART_BODY_NOT_ALLOWED"
  ) {
    return errorResponse(code, 400);
  }
  if (code === "REQUEST_BODY_TOO_LARGE") {
    return errorResponse(code, 413);
  }
  if (ruleErrors.has(code)) return errorResponse(code, 422);
  if (
    code === "STORY_MISMATCH" ||
    code === "RUN_MISMATCH" ||
    code === "GAME_ALREADY_ENDED" ||
    code === "TURN_CONFLICT" ||
    code === "RESULT_TURN_MISMATCH"
  ) {
    return errorResponse(code, 409);
  }
  if (code === "MODEL_TIMEOUT") return errorResponse("MODEL_UNAVAILABLE", 503);
  if (
    code === "MODEL_FAILURE" ||
    code.startsWith("MODEL_") ||
    code === "NPC_DECISION_INVALID" ||
    code === "NPC_CHARACTER_MISMATCH" ||
    code === "NPC_ACTION_NOT_ALLOWED"
  ) {
    return errorResponse("MODEL_FAILURE", 502);
  }
  return errorResponse("INTERNAL_ERROR", 500);
}

export function handle(request: Request): Response {
  return new URL(request.url).pathname === "/api/health"
    ? Response.json({ ok: true })
    : new Response("Not found", { status: 404 });
}

export function createHandler({
  db,
  story,
  model,
  staticRoot = "dist/web",
}: {
  db: Database;
  story: StoryRepository;
  model: JsonModel;
  staticRoot?: string;
}): (request: Request) => Promise<Response> {
  const safeModel: JsonModel = async <T>(
    request: ModelRequest<T>,
  ): Promise<T> => {
    try {
      return await model(request);
    } catch (error) {
      if (error instanceof Error && error.message === "MODEL_TIMEOUT") {
        throw error;
      }
      throw new Error("MODEL_FAILURE");
    }
  };

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/health") {
      return request.method === "GET" ? handle(request) : methodNotAllowed("GET");
    }
    if (path.startsWith("/api/story/assets/")) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      try {
        const relative = decodeURIComponent(
          path.slice("/api/story/assets/".length),
        );
        const asset = await story.loadAsset(`assets/${relative}`);
        return new Response(asset, {
          headers: {
            "content-type": asset.type || "application/octet-stream",
          },
        });
      } catch {
        return errorResponse("NOT_FOUND", 404);
      }
    }
    if (path !== "/api" && !path.startsWith("/api/")) {
      return staticResponse(request, staticRoot);
    }

    const gameRoute =
      path === "/api/game" ||
      path === "/api/game/phone" ||
      path === "/api/game/turn" ||
      path === "/api/game/restart";
    if (!gameRoute) return errorResponse("NOT_FOUND", 404);
    const allowed =
      path === "/api/game" || path === "/api/game/phone" ? "GET" : "POST";
    if (request.method !== allowed) return methodNotAllowed(allowed);

    try {
      const installation = installationId(request);
      if (path === "/api/game") {
        const run = await getOrCreateRun(db, installation, story);
        return Response.json(await toGameView({ db, story, run }));
      }
      if (path === "/api/game/phone") {
        const runId = requestedRunId(url);
        const current = db
          .query<{ id: string }, [string]>(
            "SELECT id FROM runs WHERE installation_id = ?",
          )
          .get(installation);
        if (!current || current.id !== runId) throw new Error("RUN_MISMATCH");
        const run = loadRun(db, runId);
        if (
          run.storyId !== story.manifest.id ||
          run.storyVersion !== story.manifest.version
        ) {
          throw new Error("STORY_MISMATCH");
        }
        return Response.json(
          await toPhoneView({ db, story, run }),
        );
      }
      if (path === "/api/game/restart") {
        if ((await readBody(request)).byteLength !== 0) {
          throw new Error("RESTART_BODY_NOT_ALLOWED");
        }
        const run = await restartRun(db, installation, story);
        return Response.json(await toGameView({ db, story, run }));
      }

      const body = await turnRequest(request);
      const current = db
        .query<{ id: string }, [string]>(
          "SELECT id FROM runs WHERE installation_id = ?",
        )
        .get(installation);
      if (!current || body.runId !== current.id) {
        throw new Error("RUN_MISMATCH");
      }
      const run = loadRun(db, current.id);
      await runTurn({
        db,
        story,
        runId: run.id,
        requestId: body.requestId,
        action: body.action,
        model: safeModel,
      });
      return Response.json(
        await toGameView({ db, story, run: loadRun(db, run.id) }),
      );
    } catch (error) {
      return publicError(error);
    }
  };
}

if (import.meta.main) {
  const databasePath = process.env.DATABASE_PATH ?? "data/game.sqlite";
  await mkdir(dirname(databasePath), { recursive: true });
  const [{ callJson }, story] = await Promise.all([
    import("./ai/call-json"),
    StoryRepository.open(process.env.STORY_ROOT ?? "stories/fixture"),
  ]);
  Bun.serve({
    port: Number(process.env.PORT ?? 8787),
    fetch: createHandler({
      db: openDatabase(databasePath),
      story,
      model: callJson,
    }),
  });
}
