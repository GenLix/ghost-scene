import { z } from "zod";

import {
  BaseUrlSchema,
  createJsonCaller,
  type JsonCallerConfig,
  type JsonModel,
  type ModelRequest,
} from "./json-caller";

export { createJsonCaller };
export type { JsonCallerConfig, JsonModel, ModelRequest };

const EnvSchema = z.object({
  LLM_BASE_URL: BaseUrlSchema,
  LLM_API_KEY: z.string().min(1),
  LLM_MODEL: z.string().min(1),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(0),
});

const env = (() => {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) throw new Error("MODEL_CONFIG_INVALID");
  return parsed.data;
})();

export const callJson: JsonModel = createJsonCaller({
  baseUrl: env.LLM_BASE_URL,
  apiKey: env.LLM_API_KEY,
  model: env.LLM_MODEL,
  timeoutMs: env.LLM_TIMEOUT_MS,
  maxRetries: env.LLM_MAX_RETRIES,
});
