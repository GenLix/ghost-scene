import { z } from "zod";

import type { JsonModel, ModelRequest } from "../ai/call-json";

const Id = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value);
const Summary = z
  .string()
  .min(1)
  .max(2_000)
  .refine((value) => value.trim() === value);
const ReasonCode = z.enum(["none", "stalled", "blocked_goal", "phase_entry"]);
const UniqueIds = z
  .array(Id)
  .refine((ids) => new Set(ids).size === ids.length);

const DirectorInputSchema = z
  .object({
    trigger: ReasonCode,
    failedRecoveryCount: z.number().int().nonnegative(),
    maxRecoveryAttempts: z.number().int().positive(),
    eligibleEvents: z.array(
      z
        .object({
          id: Id,
          summary: Summary,
          actorIds: UniqueIds,
        })
        .strict(),
    ),
    alternateEventId: Id.optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const eventIds = input.eligibleEvents.map(({ id }) => id);
    if (new Set(eventIds).size !== eventIds.length) {
      context.addIssue({
        code: "custom",
        message: "eligible event IDs must be unique",
        path: ["eligibleEvents"],
      });
    }
    if (
      input.alternateEventId !== undefined &&
      eventIds.includes(input.alternateEventId)
    ) {
      context.addIssue({
        code: "custom",
        message: "alternate event must not be an eligible recovery",
        path: ["alternateEventId"],
      });
    }
    if (
      input.trigger === "blocked_goal" &&
      input.failedRecoveryCount >= input.maxRecoveryAttempts &&
      input.alternateEventId === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "exhausted recovery requires an alternate event",
        path: ["alternateEventId"],
      });
    }
  });

const DirectorPlanSchema = z
  .object({
    eventIds: UniqueIds.min(1),
    awakenCharacterIds: UniqueIds,
    reasonCode: ReasonCode,
  })
  .strict();

export interface DirectorPlan {
  eventIds: string[];
  awakenCharacterIds: string[];
  reasonCode: "none" | "stalled" | "blocked_goal" | "phase_entry";
}

export interface DirectorInput {
  trigger: DirectorPlan["reasonCode"];
  failedRecoveryCount: number;
  maxRecoveryAttempts: number;
  eligibleEvents: Array<{
    id: string;
    summary: string;
    actorIds: string[];
  }>;
  alternateEventId?: string;
}

const DIRECTOR_SYSTEM = [
  "You are a bounded story director.",
  "Select only supplied authored event IDs and associated actor IDs.",
  "Do not invent facts, effects, IDs, state changes, or reasoning.",
  "Return only the requested structured plan.",
].join(" ");

export async function planDirectorTurn(
  input: DirectorInput,
  model: JsonModel,
): Promise<DirectorPlan> {
  const parsedInput = DirectorInputSchema.safeParse(input);
  if (!parsedInput.success) throw new Error("DIRECTOR_INPUT_INVALID");
  const bounded = parsedInput.data;

  if (bounded.trigger === "none") {
    return { eventIds: [], awakenCharacterIds: [], reasonCode: "none" };
  }
  if (
    bounded.trigger === "blocked_goal" &&
    bounded.failedRecoveryCount >= bounded.maxRecoveryAttempts
  ) {
    return {
      eventIds: [bounded.alternateEventId!],
      awakenCharacterIds: [],
      reasonCode: "blocked_goal",
    };
  }
  if (bounded.eligibleEvents.length <= 1) {
    const event = bounded.eligibleEvents[0];
    return {
      eventIds: event ? [event.id] : [],
      awakenCharacterIds: event?.actorIds ?? [],
      reasonCode: bounded.trigger,
    };
  }

  const request: ModelRequest<DirectorPlan> = {
    purpose: "director",
    system: DIRECTOR_SYSTEM,
    input: bounded,
    schema: DirectorPlanSchema,
  };
  const parsedPlan = DirectorPlanSchema.safeParse(await model(request));
  if (!parsedPlan.success) throw new Error("MODEL_OUTPUT_INVALID");
  const plan = parsedPlan.data;
  if (plan.reasonCode !== bounded.trigger) {
    throw new Error("MODEL_OUTPUT_INVALID");
  }

  const eligibleById = new Map(
    bounded.eligibleEvents.map((event) => [event.id, event]),
  );
  if (plan.eventIds.some((id) => !eligibleById.has(id))) {
    throw new Error("MODEL_OUTPUT_INVALID");
  }
  const selectedActorIds = new Set(
    plan.eventIds.flatMap((id) => eligibleById.get(id)!.actorIds),
  );
  if (plan.awakenCharacterIds.some((id) => !selectedActorIds.has(id))) {
    throw new Error("MODEL_OUTPUT_INVALID");
  }
  return plan;
}
