import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { mkdir, realpath, stat } from "node:fs/promises";
import { z } from "zod";

import type { JsonModel, ModelRequest } from "./ai/call-json";
import { toGameView, toItemDeviceView, toPhoneView } from "./api/view";
import type { PlayerAction, RunSnapshot } from "./contracts";
import type {
  TurnMetrics,
  TurnMetricsSink,
} from "./runtime-harness/metrics";
import { runTurn } from "./runtime-harness/run-turn";
import { openDatabase, type Database } from "./store/database";
import { RestartRequestSchema } from "./store/runs";
import { createSqliteStore } from "./store/sqlite-store";
import type { GameStore } from "./store/store";
import { StoryRepository } from "./story/repository";
import { StoryEntityIdSchema } from "./story/schema";

const MAX_BODY_BYTES = 16 * 1024;
const Id = StoryEntityIdSchema;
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
    z
      .object({
        type: z.literal("item.search"),
        itemId: Id,
        query: Text,
      })
      .strict(),
    z
      .object({
        type: z.literal("item.communicate"),
        itemId: Id,
        characterId: Id,
        mode: z.enum(["call", "message"]),
        text: Text.optional(),
      })
      .strict(),
  ],
);
const TurnRequestSchema = z
  .object({
    runId: z.string().uuid(),
    requestId: z.string().uuid(),
    expectedTurn: z.number().int().nonnegative(),
    action: PlayerActionSchema,
  })
  .strict();
const InstallationIdSchema = z.string().uuid();
const JsonMediaType =
  /^[ \t]*application\/json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8")[ \t]*)?$/i;
const ServerLimitsSchema = z
  .object({
    maxConcurrentTurns: z.number().int().positive(),
    turnsPerMinute: z.number().int().positive(),
    newRunsPerMinute: z.number().int().positive(),
  })
  .strict();
type ServerLimits = z.infer<typeof ServerLimitsSchema>;
const DEFAULT_SERVER_LIMITS: ServerLimits = {
  maxConcurrentTurns: 4,
  turnsPerMinute: 60,
  newRunsPerMinute: 20,
};

const ruleErrors = new Set([
  "UNKNOWN_OR_UNREACHABLE_LOCATION",
  "CHARACTER_NOT_PRESENT",
  "TARGET_NOT_ACCESSIBLE",
  "INVENTORY_UNAVAILABLE",
  "ITEM_NOT_VISIBLE",
  "ITEM_NOT_TAKEABLE",
  "ITEM_NOT_IN_INVENTORY",
  "ITEM_NOT_DROPPABLE",
  "ITEM_NOT_USABLE",
  "USE_TARGET_NOT_AUTHORED",
  "USE_TARGET_NOT_ACCESSIBLE",
  "PHONE_UNAVAILABLE",
  "PHONE_BROWSER_UNAVAILABLE",
  "ITEM_ARCHIVE_UNAVAILABLE",
  "ITEM_COMMUNICATOR_UNAVAILABLE",
  "EMPTY_MESSAGE_TEXT",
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

function requestedItemParams(url: URL): { runId: string; itemId: string } {
  const entries = [...url.searchParams.entries()];
  const runId = url.searchParams.get("runId");
  const itemId = url.searchParams.get("itemId");
  if (
    entries.length !== 2 ||
    !runId ||
    !itemId ||
    !InstallationIdSchema.safeParse(runId).success ||
    !Id.safeParse(itemId).success
  ) {
    throw new Error("INVALID_REQUEST");
  }
  return { runId, itemId };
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

async function jsonRequest<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<T> {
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
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("INVALID_REQUEST");
  return parsed.data;
}

async function turnRequest(
  request: Request,
): Promise<z.infer<typeof TurnRequestSchema>> {
  return jsonRequest(request, TurnRequestSchema);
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
    code === "INVALID_REQUEST"
  ) {
    return errorResponse(code, 400);
  }
  if (code === "REQUEST_BODY_TOO_LARGE") {
    return errorResponse(code, 413);
  }
  if (ruleErrors.has(code)) return errorResponse(code, 422);
  if (code === "RATE_LIMITED") return errorResponse(code, 429);
  if (code === "RUN_NOT_FOUND") {
    return errorResponse("RUN_MISMATCH", 409);
  }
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

function parseServerLimits(value: unknown): ServerLimits {
  const parsed = ServerLimitsSchema.safeParse(value);
  if (!parsed.success) throw new Error("SERVER_LIMIT_CONFIG_INVALID");
  return parsed.data;
}

function isCurrentRun(
  store: GameStore,
  installation: string,
  run: RunSnapshot,
): boolean {
  const current = store.getCurrentRunMeta(installation);
  return (
    current?.id === run.id &&
    current.turn === run.turn &&
    current.storyId === run.storyId &&
    current.storyVersion === run.storyVersion
  );
}

async function gameResponse(
  store: GameStore,
  story: StoryRepository,
  installation: string,
  run: RunSnapshot,
  assetUrl: (path: string) => string,
): Promise<Response> {
  try {
    const view = await toGameView({ store, story, run, assetUrl });
    if (!isCurrentRun(store, installation, run)) {
      throw new Error("RUN_MISMATCH");
    }
    return Response.json(view);
  } catch (error) {
    if (!isCurrentRun(store, installation, run)) {
      throw new Error("RUN_MISMATCH");
    }
    throw error;
  }
}

async function phoneResponse(
  store: GameStore,
  story: StoryRepository,
  installation: string,
  run: RunSnapshot,
): Promise<Response> {
  try {
    const view = await toPhoneView({ store, story, run });
    if (!isCurrentRun(store, installation, run)) {
      throw new Error("RUN_MISMATCH");
    }
    return Response.json(view);
  } catch (error) {
    if (!isCurrentRun(store, installation, run)) {
      throw new Error("RUN_MISMATCH");
    }
    throw error;
  }
}

async function itemDeviceResponse(
  store: GameStore,
  story: StoryRepository,
  installation: string,
  run: RunSnapshot,
  itemId: string,
): Promise<Response> {
  try {
    const view = await toItemDeviceView({ store, story, run, itemId });
    if (!isCurrentRun(store, installation, run)) {
      throw new Error("RUN_MISMATCH");
    }
    return Response.json(view);
  } catch (error) {
    if (!isCurrentRun(store, installation, run)) {
      throw new Error("RUN_MISMATCH");
    }
    throw error;
  }
}

export function handle(request: Request): Response {
  return new URL(request.url).pathname === "/api/health"
    ? Response.json({ ok: true })
    : new Response("Not found", { status: 404 });
}

export function writeTurnMetrics(metrics: TurnMetrics): void {
  process.stdout.write(`${JSON.stringify(metrics)}\n`);
}

export function createHandler({
  db,
  store: providedStore,
  story,
  model,
  staticRoot = "dist/web",
  limits = DEFAULT_SERVER_LIMITS,
  now = Date.now,
  metricsSink,
  assetSigningSecret,
}: {
  db: Database;
  store?: GameStore;
  story: StoryRepository;
  model: JsonModel;
  staticRoot?: string;
  limits?: ServerLimits;
  now?: () => number;
  metricsSink?: TurnMetricsSink;
  assetSigningSecret?: string;
}): (request: Request) => Promise<Response> {
  const store = providedStore ?? createSqliteStore(db);
  const safeLimits = parseServerLimits(limits);
  const acceptedTurns: number[] = [];
  const acceptedRuns: number[] = [];
  const assetSecret = assetSigningSecret
    ? createHash("sha256").update(assetSigningSecret).digest()
    : randomBytes(32);
  let activeTurns = 0;

  function assetPayload(
    runId: string,
    issuedTurn: number,
    assetPath: string,
  ): string {
    return JSON.stringify([
      story.manifest.id,
      story.manifest.version,
      runId,
      issuedTurn,
      assetPath,
    ]);
  }

  function signAsset(run: RunSnapshot, assetPath: string): string {
    const signature = createHmac("sha256", assetSecret)
      .update(assetPayload(run.id, run.turn, assetPath))
      .digest("base64url");
    const query = new URLSearchParams({
      storyId: story.manifest.id,
      storyVersion: story.manifest.version,
      runId: run.id,
      turn: String(run.turn),
      signature,
    });
    const path = assetPath
      .slice("assets/".length)
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    return `/api/story/assets/${path}?${query}`;
  }

  function verifyAsset(url: URL, assetPath: string): boolean {
    const entries = [...url.searchParams.entries()];
    const required = new Set([
      "storyId",
      "storyVersion",
      "runId",
      "turn",
      "signature",
    ]);
    if (
      entries.length !== required.size ||
      entries.some(([key]) => !required.delete(key)) ||
      required.size !== 0
    ) {
      return false;
    }
    const storyId = url.searchParams.get("storyId")!;
    const storyVersion = url.searchParams.get("storyVersion")!;
    const runId = url.searchParams.get("runId")!;
    const turnText = url.searchParams.get("turn")!;
    const signatureText = url.searchParams.get("signature")!;
    if (
      storyId !== story.manifest.id ||
      storyVersion !== story.manifest.version ||
      !InstallationIdSchema.safeParse(runId).success ||
      !/^(?:0|[1-9]\d*)$/.test(turnText) ||
      !/^[A-Za-z0-9_-]{43}$/.test(signatureText)
    ) {
      return false;
    }
    const issuedTurn = Number(turnText);
    if (!Number.isSafeInteger(issuedTurn)) return false;
    const run = store.getRunMetaById(runId);
    if (
      !run ||
      run.id !== runId ||
      run.storyId !== storyId ||
      run.storyVersion !== storyVersion ||
      run.turn < issuedTurn
    ) {
      return false;
    }
    let supplied: Buffer;
    try {
      supplied = Buffer.from(signatureText, "base64url");
    } catch {
      return false;
    }
    if (supplied.toString("base64url") !== signatureText) return false;
    const expected = createHmac("sha256", assetSecret)
      .update(assetPayload(runId, issuedTurn, assetPath))
      .digest();
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  function prune(timestamps: number[], timestamp: number): void {
    const cutoff = timestamp - 60_000;
    while (timestamps[0] !== undefined && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
  }

  function admitNewRun(): void {
    const timestamp = now();
    prune(acceptedRuns, timestamp);
    if (acceptedRuns.length >= safeLimits.newRunsPerMinute) {
      throw new Error("RATE_LIMITED");
    }
    acceptedRuns.push(timestamp);
  }

  function admitModelTurn(): () => void {
    const timestamp = now();
    prune(acceptedTurns, timestamp);
    if (
      activeTurns >= safeLimits.maxConcurrentTurns ||
      acceptedTurns.length >= safeLimits.turnsPerMinute
    ) {
      throw new Error("RATE_LIMITED");
    }
    activeTurns += 1;
    acceptedTurns.push(timestamp);
    return () => {
      activeTurns -= 1;
    };
  }

  const safeModel: JsonModel = async <T>(
    request: ModelRequest<T>,
  ): Promise<T> => {
    try {
      return await model(request);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "MODEL_TIMEOUT" ||
          error.message === "MODEL_OUTPUT_INVALID")
      ) {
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
        const assetPath = `assets/${relative}`;
        if (!verifyAsset(url, assetPath)) throw new Error("NOT_FOUND");
        const asset = await story.loadAsset(assetPath);
        if (!verifyAsset(url, assetPath)) throw new Error("NOT_FOUND");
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
      path === "/api/game/item" ||
      path === "/api/game/turn" ||
      path === "/api/game/restart";
    if (!gameRoute) return errorResponse("NOT_FOUND", 404);
    const allowed =
      path === "/api/game" ||
      path === "/api/game/phone" ||
      path === "/api/game/item"
        ? "GET"
        : "POST";
    if (request.method !== allowed) return methodNotAllowed(allowed);

    try {
      const installation = installationId(request);
      if (path === "/api/game") {
        if (!store.getCurrentRunMeta(installation)) admitNewRun();
        const run = await store.getOrCreateRun(installation, story);
        return await gameResponse(store, story, installation, run, (path) =>
          signAsset(run, path),
        );
      }
      if (path === "/api/game/phone") {
        const runId = requestedRunId(url);
        const current = store.getCurrentRunMeta(installation);
        if (!current || current.id !== runId) throw new Error("RUN_MISMATCH");
        const run = store.loadRun(runId);
        if (
          run.storyId !== story.manifest.id ||
          run.storyVersion !== story.manifest.version
        ) {
          throw new Error("STORY_MISMATCH");
        }
        return await phoneResponse(store, story, installation, run);
      }
      if (path === "/api/game/item") {
        const { runId, itemId } = requestedItemParams(url);
        const current = store.getCurrentRunMeta(installation);
        if (!current || current.id !== runId) throw new Error("RUN_MISMATCH");
        const run = store.loadRun(runId);
        if (
          run.storyId !== story.manifest.id ||
          run.storyVersion !== story.manifest.version
        ) {
          throw new Error("STORY_MISMATCH");
        }
        return await itemDeviceResponse(store, story, installation, run, itemId);
      }
      if (path === "/api/game/restart") {
        const body = await jsonRequest(request, RestartRequestSchema);
        admitNewRun();
        const run = await store.restartRun(installation, story, body);
        return await gameResponse(store, story, installation, run, (path) =>
          signAsset(run, path),
        );
      }

      const body = await turnRequest(request);
      const current = store.getCurrentRunMeta(installation);
      if (!current || body.runId !== current.id) {
        throw new Error("RUN_MISMATCH");
      }
      const run = store.loadRun(current.id);
      let releaseTurn: (() => void) | undefined;
      const inFlightModelCalls: Promise<unknown>[] = [];
      const guardedModel: JsonModel = async <T>(
        modelRequest: ModelRequest<T>,
      ): Promise<T> => {
        releaseTurn ??= admitModelTurn();
        const modelCall = safeModel(modelRequest);
        inFlightModelCalls.push(modelCall);
        return modelCall;
      };
      try {
        await runTurn({
          db,
          story,
          runId: run.id,
          requestId: body.requestId,
          expectedTurn: body.expectedTurn,
          action: body.action,
          model: guardedModel,
          metricsSink,
        });
      } finally {
        await Promise.allSettled(inFlightModelCalls);
        releaseTurn?.();
      }
      const committed = store.loadRun(run.id);
      return await gameResponse(
        store,
        story,
        installation,
        committed,
        (path) => signAsset(committed, path),
      );
    } catch (error) {
      return publicError(error);
    }
  };
}

if (import.meta.main) {
  const limits = parseServerLimits({
    maxConcurrentTurns: Number(
      process.env.MAX_CONCURRENT_TURNS ??
        DEFAULT_SERVER_LIMITS.maxConcurrentTurns,
    ),
    turnsPerMinute: Number(
      process.env.MAX_TURNS_PER_MINUTE ??
        DEFAULT_SERVER_LIMITS.turnsPerMinute,
    ),
    newRunsPerMinute: Number(
      process.env.MAX_NEW_RUNS_PER_MINUTE ??
        DEFAULT_SERVER_LIMITS.newRunsPerMinute,
    ),
  });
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
      limits,
      metricsSink: writeTurnMetrics,
      assetSigningSecret: process.env.ASSET_SIGNING_SECRET,
    }),
  });
}
