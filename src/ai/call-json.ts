import { z } from "zod";

export interface ModelRequest<T> {
  purpose: "director" | "npc";
  system: string;
  input: unknown;
  schema: z.ZodType<T>;
}

export type JsonModel = <T>(request: ModelRequest<T>) => Promise<T>;

const EnvSchema = z.object({
  LLM_BASE_URL: z.string().url().refine((value) => {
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
  }),
  LLM_API_KEY: z.string().min(1),
  LLM_MODEL: z.string().min(1),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
});

const env = (() => {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) throw new Error("MODEL_CONFIG_INVALID");
  return parsed.data;
})();

const modelBaseUrl = new URL(env.LLM_BASE_URL);
modelBaseUrl.pathname = modelBaseUrl.pathname.replace(/\/?$/, "/");
const completionsUrl = new URL("chat/completions", modelBaseUrl);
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

export const callJson: JsonModel = async <T>(
  request: ModelRequest<T>,
): Promise<T> => {
  const system = `${request.system}\n\nOutput JSON Schema:\n${JSON.stringify(
    z.toJSONSchema(request.schema),
  )}`;
  let response: Response;
  try {
    response = await fetch(completionsUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.LLM_MODEL,
        temperature: 0.4,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: JSON.stringify(request.input) },
        ],
      }),
      signal: AbortSignal.timeout(env.LLM_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(isTimeout(error) ? "MODEL_TIMEOUT" : "MODEL_REQUEST_FAILED");
  }
  if (!response.ok) throw new Error("MODEL_HTTP_ERROR");

  let envelope: unknown;
  try {
    envelope = JSON.parse(await readResponse(response));
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "LLM_RESPONSE_TOO_LARGE" ||
        error.message === "MODEL_RESPONSE_INVALID" ||
        error.message === "MODEL_TIMEOUT")
    ) {
      throw error;
    }
    throw new Error("MODEL_RESPONSE_INVALID");
  }
  const parsedEnvelope = ResponseSchema.safeParse(envelope);
  if (!parsedEnvelope.success) throw new Error("MODEL_RESPONSE_INVALID");

  let content: unknown;
  try {
    let json = parsedEnvelope.data.choices[0]!.message.content.trim();
    if (json.startsWith("<think>")) {
      const end = json.indexOf("</think>");
      if (end < 0) throw new Error("MODEL_JSON_INVALID");
      json = json.slice(end + "</think>".length).trim();
    }
    content = JSON.parse(json);
  } catch {
    throw new Error("MODEL_JSON_INVALID");
  }
  const parsedContent = request.schema.safeParse(content);
  if (!parsedContent.success) throw new Error("MODEL_OUTPUT_INVALID");
  return parsedContent.data;
};
