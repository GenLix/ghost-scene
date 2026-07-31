import { z } from "zod";

import { callJson } from "../src/ai/call-json";

const result = await callJson({
  purpose: "npc",
  system: "Return the requested harmless JSON value.",
  input: { requested: { ok: true } },
  schema: z.object({ ok: z.literal(true) }).strict(),
});

console.log(JSON.stringify(result));
