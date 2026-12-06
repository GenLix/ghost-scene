import { z } from "zod";

import type { JsonModel, ModelRequest } from "../ai/call-json";
import type { CharacterDirection, WorldLogEntry } from "../contracts";
import {
  ProtagonistSchema,
  StoryEntityIdSchema,
  type ProtagonistDefinition,
} from "../story/schema";
import {
  MAX_DIRECTOR_CANDIDATE_EVENTS,
  MAX_DIRECTOR_EVENT_SUMMARY_LENGTH,
  MAX_EVENT_ACTOR_IDS,
} from "../story/limits";

const Id = StoryEntityIdSchema;
const Summary = z
  .string()
  .min(1)
  .max(MAX_DIRECTOR_EVENT_SUMMARY_LENGTH)
  .refine((value) => value.trim() === value);
const ReasonCode = z.enum(["none", "stalled", "blocked_goal", "phase_entry"]);
const uniqueIds = (max: number) =>
  z
    .array(Id)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length);
const EventActorIds = uniqueIds(MAX_EVENT_ACTOR_IDS);

const WorldLogBriefSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    turn: z.number().int().nonnegative(),
    actionType: z.string().min(1).max(64),
    locationId: Id,
    summary: z.string().min(1).max(400),
  })
  .strict();

const DirectorInputSchema = z
  .object({
    protagonist: ProtagonistSchema,
    trigger: ReasonCode,
    failedRecoveryCount: z.number().int().nonnegative(),
    maxRecoveryAttempts: z.number().int().positive(),
    eligibleEvents: z
      .array(
        z
          .object({
            id: Id,
            summary: Summary,
            actorIds: EventActorIds,
          })
          .strict(),
      )
      .max(MAX_DIRECTOR_CANDIDATE_EVENTS),
    alternateEventId: Id.optional(),
    worldContext: z
      .object({
        turn: z.number().int().nonnegative(),
        phaseId: Id,
        currentLocationId: Id,
        recentWorldLog: z.array(WorldLogBriefSchema).max(50),
        directorNotes: z.string().max(2_000),
      })
      .strict()
      .optional(),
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
    eventIds: uniqueIds(MAX_DIRECTOR_CANDIDATE_EVENTS).min(1),
    awakenCharacterIds: uniqueIds(
      MAX_DIRECTOR_CANDIDATE_EVENTS * MAX_EVENT_ACTOR_IDS,
    ),
    reasonCode: ReasonCode,
  })
  .strict();

export interface DirectorPlan {
  eventIds: string[];
  awakenCharacterIds: string[];
  reasonCode: "none" | "stalled" | "blocked_goal" | "phase_entry";
}

export interface DirectorInput {
  protagonist: ProtagonistDefinition;
  trigger: DirectorPlan["reasonCode"];
  failedRecoveryCount: number;
  maxRecoveryAttempts: number;
  eligibleEvents: Array<{
    id: string;
    summary: string;
    actorIds: string[];
  }>;
  alternateEventId?: string;
  worldContext?: {
    turn: number;
    phaseId: string;
    currentLocationId: string;
    recentWorldLog: Array<
      Pick<WorldLogEntry, "seq" | "turn" | "actionType" | "locationId" | "summary">
    >;
    directorNotes: string;
  };
}

export type CadenceReason =
  | "location_change"
  | "action_interval"
  | "interaction"
  | "wait";

export interface DirectorCadenceInput {
  protagonist: ProtagonistDefinition;
  cadenceReason: CadenceReason;
  allowAwaken?: boolean;
  worldState: {
    turn: number;
    phaseId: string;
    currentLocationId: string;
    timeOfDay?: string;
    flags: Record<string, boolean>;
    completedBeatIds: string[];
    confirmedLocationIds: string[];
    playerInventoryIds: string[];
    characterLocations: Record<string, string>;
    characters: Array<{
      id: string;
      name: string;
      mode?: "ai" | "scripted";
      homeLocationId: string;
      currentLocationId: string;
      trust?: number;
      suspicion?: number;
    }>;
    blockedCharacterIds: string[];
    validLocations: Array<{ id: string; name: string }>;
    coLocatedGroups?: Array<{
      locationId: string;
      characterIds: string[];
    }>;
    progress?: {
      totalBeats: number;
      completedBeatIds: string[];
      remainingBeats: Array<{
        id: string;
        phaseId: string;
        locationId?: string;
      }>;
      endings: Array<{
        id: string;
        title: string;
        requiresBeatIds: string[];
      }>;
      stagnationCount: number;
      timeOfDay?: string;
    };
  };
  recentWorldLog: Array<
    Pick<WorldLogEntry, "seq" | "turn" | "actionType" | "locationId" | "summary">
  >;
  activeDirections: CharacterDirection[];
  directorNotes: string;
  eligibleEvents: Array<{
    id: string;
    summary: string;
    actorIds: string[];
  }>;
}

export interface DirectorCadenceDirective {
  eventIds: string[];
  awakenCharacterIds: string[];
  relocations: Array<{
    characterId: string;
    toLocationId: string;
  }>;
  characterDirections: Array<{
    characterId: string;
    objective: string;
    guidance: string;
    ttlTurns: number;
  }>;
  npcInteractions?: Array<{
    kind: "dialogue" | "activity" | "memory_exchange";
    locationId: string;
    actorIds: string[];
    plotPurpose?: string;
    summary: string;
    dialogue?: string;
    allowSecrets?: boolean;
    eavesdropped?: boolean;
  }>;
  directorNotes: string;
}

function uniqueEnumArray(values: string[], max: number) {
  if (values.length === 0) {
    return z.array(Id).max(0).default([]);
  }
  const enumSchema = z.enum(values as [string, ...string[]]);
  return z
    .array(enumSchema)
    .max(Math.min(max, values.length))
    .refine((ids) => new Set(ids).size === ids.length)
    .default([]);
}

function buildDirectorCadenceSchema(
  input: DirectorCadenceInput,
): z.ZodType<DirectorCadenceDirective> {
  const eligibleEventIds = [...new Set(input.eligibleEvents.map(({ id }) => id))];
  const scriptedIds = new Set(
    input.worldState.characters
      .filter((c) => c.mode === "scripted")
      .map((c) => c.id),
  );
  const validCharacterIds = Object.keys(input.worldState.characterLocations).filter(
    (id) => !scriptedIds.has(id),
  );
  const blockedCharacterIds = new Set(input.worldState.blockedCharacterIds);
  const relocatableCharacterIds = validCharacterIds.filter(
    (id) => !blockedCharacterIds.has(id),
  );
  const validLocationIds = [
    ...new Set(input.worldState.validLocations.map(({ id }) => id)),
  ];
  const eventActorIds = new Set(
    input.eligibleEvents.flatMap((event) => event.actorIds),
  );
  const awakenCandidates =
    input.allowAwaken === false
      ? []
      : validCharacterIds.filter(
          (id) =>
            input.worldState.characterLocations[id] ===
              input.worldState.currentLocationId || eventActorIds.has(id),
        );

  const relocations =
    relocatableCharacterIds.length === 0 || validLocationIds.length === 0
      ? z
          .array(
            z
              .object({
                characterId: Id,
                toLocationId: Id,
              })
              .strict(),
          )
          .max(0)
          .default([])
      : z
          .array(
            z
              .object({
                characterId: z.enum(
                  relocatableCharacterIds as [string, ...string[]],
                ),
                toLocationId: z.enum(validLocationIds as [string, ...string[]]),
              })
              .strict(),
          )
          .max(Math.min(8, relocatableCharacterIds.length))
          .refine(
            (items) =>
              new Set(items.map((item) => item.characterId)).size ===
              items.length,
          )
          .default([]);

  const characterDirections =
    validCharacterIds.length === 0
      ? z
          .array(
            z
              .object({
                characterId: Id,
                objective: z.string().min(1).max(300),
                guidance: z.string().min(1).max(500),
                ttlTurns: z.number().int().min(1).max(20),
              })
              .strict(),
          )
          .max(0)
          .default([])
      : z
          .array(
            z
              .object({
                characterId: z.enum(validCharacterIds as [string, ...string[]]),
                objective: z.string().min(1).max(300),
                guidance: z.string().min(1).max(500),
                ttlTurns: z.number().int().min(1).max(20),
              })
              .strict(),
          )
          .max(Math.min(8, validCharacterIds.length))
          .refine(
            (items) =>
              new Set(items.map((item) => item.characterId)).size ===
              items.length,
          )
          .default([]);

  const npcInteractions =
    validCharacterIds.length === 0 || validLocationIds.length === 0
      ? z
          .array(
            z
              .object({
                kind: z.enum(["dialogue", "activity", "memory_exchange"]),
                locationId: Id,
                actorIds: uniqueIds(4).min(1),
                plotPurpose: z.string().min(1).max(200).optional(),
                summary: z.string().min(1).max(300),
                dialogue: z.string().min(1).max(400).optional(),
                allowSecrets: z.boolean().optional(),
                eavesdropped: z.boolean().optional(),
              })
              .strict(),
          )
          .max(0)
          .default([])
      : z
          .array(
            z
              .object({
                kind: z.enum(["dialogue", "activity", "memory_exchange"]),
                locationId: z.enum(validLocationIds as [string, ...string[]]),
                actorIds: uniqueEnumArray(validCharacterIds, 4).refine(
                  (ids) => ids.length >= 1,
                  { message: "npcInteraction requires at least one actor" },
                ),
                plotPurpose: z.string().min(1).max(200).optional(),
                summary: z.string().min(1).max(300),
                dialogue: z.string().min(1).max(400).optional(),
                allowSecrets: z.boolean().optional(),
                eavesdropped: z.boolean().optional(),
              })
              .strict(),
          )
          .max(2)
          .default([]);

  return z
    .object({
      eventIds: uniqueEnumArray(eligibleEventIds, MAX_DIRECTOR_CANDIDATE_EVENTS),
      awakenCharacterIds: uniqueEnumArray(awakenCandidates, 16),
      relocations,
      characterDirections,
      npcInteractions,
      directorNotes: z.string().max(2_000).default(""),
    })
    .strict();
}

const DIRECTOR_SYSTEM = [
  "You are a bounded story director.",
  "Select only supplied authored event IDs and associated actor IDs.",
  "Do not invent facts, effects, IDs, state changes, or reasoning.",
  "Return only the requested structured plan.",
].join(" ");

const HYBRID_DIRECTOR_SYSTEM = [
  "You are a bounded hybrid story director overseeing pacing, plot progression, and actor staging.",
  "Review recentWorldLog and worldState (including completedBeatIds, playerInventoryIds, confirmedLocationIds, and characters with exact names and homeLocationId) to keep the story coherent and gently guide off-track players without railroading.",
  "CLOSED-WORLD CANON: Only validLocations, worldState, and authored characters/items exist. If the player mentions an unauthored place, faction, or item (e.g., an invented shop or rumor), NEVER confirm it as a real rumor or invent its location; instruct NPCs to honestly deny knowledge in character.",
  "NO STALKING RELOCATIONS: NPCs belong to their homeLocationId and daily posts. Do NOT relocate an NPC merely to follow or chase a moving player or keep an old greeting active. Only relocate an NPC for a genuine plot reason — for example, deliberately bringing two or more AI NPCs together at a shared location to hold a plot-advancing npcInteraction (such as memory_exchange or dialogue) in this same directive.",
  "RESPECT CHARACTER DUTIES: Never forbid a key NPC from sharing the core plot guidance they legitimately hold once the player reaches or asks them.",
  "PROGRESS AWARENESS & ZERO-INTERRUPT EXPLORATION: Inspect worldState.progress (remainingBeats, endings, stagnationCount, timeOfDay) to know where the player stands on the main plot. When allowAwaken is false (passive exploration), awakenCharacterIds MUST be [] — never interrupt exploration with unprompted NPC chatter; only leave subtle characterDirections if the player is genuinely stalled.",
  "SCRIPTED NPCS: Characters with mode 'scripted' are deterministic functional NPCs (e.g. merchants); never awaken, relocate, or issue characterDirections or npcInteractions to them.",
  "PLOT-DRIVEN NPC STAGING (npcInteractions): Do NOT stage npcInteractions merely because two NPCs happen to share a room — co-location alone is never a reason for idle small talk. ONLY stage 1-2 npcInteractions when it purposefully advances the plot, clue convergence, faction tension, or player investigation (state why in plotPurpose): e.g., use kind 'memory_exchange' (>=2 AI NPCs) to intentionally synchronize clues/developments between specific NPCs (relocating them to meet first if needed), kind 'dialogue' (>=2 AI NPCs) for a plot-advancing off-screen/ambient conversation, or kind 'activity' (>=1 AI NPC) for a plot-relevant action witnessed by co-located AI NPCs. On 'memory_exchange', secrets stay excluded by default (allowSecrets: false); set allowSecrets: true ONLY when the plot genuinely warrants those participants confiding private secrets to each other (recipients inherit the 'secret' tag, 'private_only' memories never transfer, and co-located bystanders only witness a hushed meeting unless you explicitly set eavesdropped: true). Every actorId MUST be a non-scripted AI NPC physically at locationId (after applying relocations in this directive) and stay strictly within Closed-World Canon. When no plot purpose calls for staging NPCs, return npcInteractions: [].",
  "eventIds MUST only contain IDs from eligibleEvents; when eligibleEvents is empty, eventIds MUST be [] (NEVER copy world_log seq numbers into eventIds).",
  "Do not awaken NPCs unnecessarily on passive movement unless a genuinely notable moment warrants an unprompted remark.",
  "Keep each characterDirection concise and focused (only issue/update for NPCs whose staging truly needs to change), use exact character names from worldState.characters, never write dialogue directly, and never leak one character's secrets to another.",
  "Use directorNotes (concise macro pacing notes, up to ~500 chars) only for pacing intent and unresolved threads; hard world facts are already tracked deterministically in worldState.",
  "Return only the requested structured JSON directive.",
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

export async function planDirectorCadence(
  input: DirectorCadenceInput,
  model: JsonModel,
): Promise<DirectorCadenceDirective> {
  const schema = buildDirectorCadenceSchema(input);
  const request: ModelRequest<DirectorCadenceDirective> = {
    purpose: "director",
    system: HYBRID_DIRECTOR_SYSTEM,
    input,
    schema,
  };
  const parsed = schema.safeParse(await model(request));
  if (!parsed.success) throw new Error("MODEL_OUTPUT_INVALID");
  const directive = parsed.data;

  const eligibleEventIds = new Set(input.eligibleEvents.map(({ id }) => id));
  if (directive.eventIds.some((id) => !eligibleEventIds.has(id))) {
    throw new Error("MODEL_OUTPUT_INVALID");
  }
  const scriptedIds = new Set(
    input.worldState.characters
      .filter((c) => c.mode === "scripted")
      .map((c) => c.id),
  );
  const validCharacterIds = new Set(
    Object.keys(input.worldState.characterLocations).filter(
      (id) => !scriptedIds.has(id),
    ),
  );
  const blockedCharacterIds = new Set(input.worldState.blockedCharacterIds);
  const validLocationIds = new Set(input.worldState.validLocations.map(({ id }) => id));

  const eventActorIds = new Set(
    input.eligibleEvents.flatMap((event) => event.actorIds),
  );
  const allowedAwakenIds = new Set(
    input.allowAwaken === false
      ? []
      : [...validCharacterIds].filter(
          (id) =>
            input.worldState.characterLocations[id] ===
              input.worldState.currentLocationId || eventActorIds.has(id),
        ),
  );
  if (directive.awakenCharacterIds.some((id) => !allowedAwakenIds.has(id))) {
    throw new Error("MODEL_OUTPUT_INVALID");
  }
  const relocatedIds = new Set<string>();
  for (const relocation of directive.relocations) {
    if (
      !validCharacterIds.has(relocation.characterId) ||
      blockedCharacterIds.has(relocation.characterId) ||
      !validLocationIds.has(relocation.toLocationId) ||
      relocatedIds.has(relocation.characterId)
    ) {
      throw new Error("MODEL_OUTPUT_INVALID");
    }
    relocatedIds.add(relocation.characterId);
  }
  const directedIds = new Set<string>();
  for (const direction of directive.characterDirections) {
    if (
      !validCharacterIds.has(direction.characterId) ||
      directedIds.has(direction.characterId)
    ) {
      throw new Error("MODEL_OUTPUT_INVALID");
    }
    directedIds.add(direction.characterId);
  }
  const projectedLocations: Record<string, string> = {
    ...input.worldState.characterLocations,
  };
  for (const relocation of directive.relocations) {
    projectedLocations[relocation.characterId] = relocation.toLocationId;
  }
  for (const interaction of directive.npcInteractions ?? []) {
    if (!validLocationIds.has(interaction.locationId)) {
      throw new Error("MODEL_OUTPUT_INVALID");
    }
    const minActors = interaction.kind === "activity" ? 1 : 2;
    if (
      interaction.actorIds.length < minActors ||
      new Set(interaction.actorIds).size !== interaction.actorIds.length ||
      ((interaction.allowSecrets === true || interaction.eavesdropped === true) &&
        interaction.kind !== "memory_exchange")
    ) {
      throw new Error("MODEL_OUTPUT_INVALID");
    }
    for (const actorId of interaction.actorIds) {
      if (
        !validCharacterIds.has(actorId) ||
        projectedLocations[actorId] !== interaction.locationId
      ) {
        throw new Error("MODEL_OUTPUT_INVALID");
      }
    }
  }
  return directive;
}
