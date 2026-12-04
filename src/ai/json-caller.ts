import { z } from "zod";

export interface ModelRequest<T> {
  purpose: "director" | "npc";
  system: string;
  input: unknown;
  schema: z.ZodType<T>;
}

export type JsonModel = <T>(request: ModelRequest<T>) => Promise<T>;

export interface JsonCallerConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

export const BaseUrlSchema = z.string().url().refine((value) => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
});

const ConfigSchema = z.object({
  baseUrl: BaseUrlSchema,
  apiKey: z.string().min(1),
  model: z.string().min(1),
  timeoutMs: z.number().int().positive().default(60_000),
  maxRetries: z.number().int().min(0).max(3).default(0),
});

const MAX_RESPONSE_BYTES = 1_048_576;

const ResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().min(1) }),
      }),
    )
    .min(1),
});

function isTimeout(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

async function readResponse(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("LLM_RESPONSE_TOO_LARGE");
  }
  if (response.body === null) throw new Error("MODEL_RESPONSE_INVALID");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("LLM_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "LLM_RESPONSE_TOO_LARGE"
    ) {
      throw error;
    }
    if (isTimeout(error)) throw new Error("MODEL_TIMEOUT");
    throw new Error("MODEL_RESPONSE_INVALID");
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function stripJsonWrapper(raw: string): string {
  let json = raw.trim();
  if (json.startsWith("<think>")) {
    const end = json.indexOf("</think>");
    if (end < 0) throw new Error("MODEL_JSON_INVALID");
    json = json.slice(end + "</think>".length).trim();
  }
  const fenceMatch = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(json);
  if (fenceMatch) {
    json = fenceMatch[1]!.trim();
  }
  return json;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export function createJsonCaller(config: JsonCallerConfig): JsonModel {
  const parsedConfig = ConfigSchema.safeParse({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    timeoutMs: config.timeoutMs ?? 60_000,
    maxRetries: config.maxRetries ?? 0,
  });
  if (!parsedConfig.success) throw new Error("MODEL_CONFIG_INVALID");

  const modelBaseUrl = new URL(parsedConfig.data.baseUrl);
  modelBaseUrl.pathname = modelBaseUrl.pathname.replace(/\/?$/, "/");
  const completionsUrl = new URL("chat/completions", modelBaseUrl);

  return async <T>(request: ModelRequest<T>): Promise<T> => {
    const doFetch = config.fetchImpl ?? globalThis.fetch;
    const baseSystem = `${request.system}\n\nOutput JSON Schema:\n${JSON.stringify(
      z.toJSONSchema(request.schema),
    )}`;
    const maxAttempts = 1 + parsedConfig.data.maxRetries;
    let repairHint: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const system = repairHint
        ? `${baseSystem}\n\nPrevious response failed validation (${repairHint}). Return ONLY a valid JSON object strictly matching the schema.`
        : baseSystem;

      let response: Response;
      try {
        response = await doFetch(completionsUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${parsedConfig.data.apiKey}`,
          },
          body: JSON.stringify({
            model: parsedConfig.data.model,
            temperature: 0.4,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: system },
              { role: "user", content: JSON.stringify(request.input) },
            ],
          }),
          signal: AbortSignal.timeout(parsedConfig.data.timeoutMs),
        });
      } catch (error) {
        if (isTimeout(error)) {
          if (attempt < maxAttempts) continue;
          throw new Error("MODEL_TIMEOUT");
        }
        if (attempt < maxAttempts) continue;
        throw new Error("MODEL_REQUEST_FAILED");
      }

      if (!response.ok) {
        if (attempt < maxAttempts && isTransientHttpStatus(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        throw new Error("MODEL_HTTP_ERROR");
      }

      let envelope: unknown;
      try {
        envelope = JSON.parse(await readResponse(response));
      } catch (error) {
        if (error instanceof Error && error.message === "MODEL_TIMEOUT") {
          if (attempt < maxAttempts) continue;
          throw error;
        }
        if (
          error instanceof Error &&
          (error.message === "LLM_RESPONSE_TOO_LARGE" ||
            error.message === "MODEL_RESPONSE_INVALID")
        ) {
          throw error;
        }
        throw new Error("MODEL_RESPONSE_INVALID");
      }
      const parsedEnvelope = ResponseSchema.safeParse(envelope);
      if (!parsedEnvelope.success) throw new Error("MODEL_RESPONSE_INVALID");

      let content: unknown;
      try {
        const json = stripJsonWrapper(parsedEnvelope.data.choices[0]!.message.content);
        content = JSON.parse(json);
      } catch {
        if (attempt < maxAttempts) {
          repairHint = "invalid JSON syntax";
          continue;
        }
        throw new Error("MODEL_JSON_INVALID");
      }

      const parsedContent = request.schema.safeParse(content);
      if (!parsedContent.success) {
        if (attempt < maxAttempts) {
          repairHint = parsedContent.error.issues
            .slice(0, 3)
            .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
            .join("; ");
          continue;
        }
        throw new Error("MODEL_OUTPUT_INVALID");
      }
      return parsedContent.data;
    }

    throw new Error("MODEL_FAILURE");
  };
}
