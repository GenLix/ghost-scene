import { z } from "zod";

export interface ModelRequest<T> {
  purpose: "director" | "npc";
  system: string;
  input: unknown;
  schema: z.ZodType<T>;
}

export type JsonModel = <T>(request: ModelRequest<T>) => Promise<T>;

const EnvSchema = z.object({
  LLM_BASE_URL: z.string().url(),
  LLM_API_KEY: z.string().min(1),
  LLM_MODEL: z.string().min(1),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
});

const env = (() => {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) throw new Error("MODEL_CONFIG_INVALID");
  return parsed.data;
})();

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

export const callJson: JsonModel = async <T>(
  request: ModelRequest<T>,
): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(
      `${env.LLM_BASE_URL.replace(/\/+$/, "")}/chat/completions`,
      {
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
            { role: "system", content: request.system },
            { role: "user", content: JSON.stringify(request.input) },
          ],
        }),
        signal: AbortSignal.timeout(env.LLM_TIMEOUT_MS),
      },
    );
  } catch (error) {
    throw new Error(isTimeout(error) ? "MODEL_TIMEOUT" : "MODEL_REQUEST_FAILED");
  }
  if (!response.ok) throw new Error("MODEL_HTTP_ERROR");

  let envelope: unknown;
  try {
    envelope = await response.json();
  } catch {
    throw new Error("MODEL_RESPONSE_INVALID");
  }
  const parsedEnvelope = ResponseSchema.safeParse(envelope);
  if (!parsedEnvelope.success) throw new Error("MODEL_RESPONSE_INVALID");

  let content: unknown;
  try {
    content = JSON.parse(parsedEnvelope.data.choices[0]!.message.content);
  } catch {
    throw new Error("MODEL_JSON_INVALID");
  }
  const parsedContent = request.schema.safeParse(content);
  if (!parsedContent.success) throw new Error("MODEL_OUTPUT_INVALID");
  return parsedContent.data;
};
