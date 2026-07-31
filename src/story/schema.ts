import { z } from "zod";

import {
  MAX_DIRECTOR_CANDIDATE_EVENTS,
  MAX_DIRECTOR_EVENT_SUMMARY_LENGTH,
  MAX_DIRECTOR_ID_LENGTH,
  MAX_EVENT_ACTOR_IDS,
} from "./limits";

const NonEmptyString = z.string().min(1);
const DirectorId = NonEmptyString.max(MAX_DIRECTOR_ID_LENGTH);
export const RelationshipSchema = z
  .object({
    characterId: NonEmptyString,
    description: NonEmptyString,
  })
  .strict();

export const ProtagonistSchema = z
  .object({
    id: z.literal("player"),
    name: NonEmptyString,
    background: NonEmptyString,
    abilities: z.array(NonEmptyString),
    relationships: z.array(RelationshipSchema),
  })
  .strict();

export const ConditionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("flag"), id: NonEmptyString, equals: z.boolean() }).strict(),
  z
    .object({
      type: z.literal("location"),
      characterId: NonEmptyString,
      locationId: NonEmptyString,
    })
    .strict(),
  z
    .object({
      type: z.literal("item_holder"),
      itemId: NonEmptyString,
      holderType: z.enum(["player", "location", "character"]),
      holderId: NonEmptyString,
    })
    .strict(),
]);

export const EffectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("set_flag"), id: NonEmptyString, value: z.boolean() }).strict(),
  z
    .object({
      type: z.literal("move_character"),
      characterId: NonEmptyString,
      locationId: NonEmptyString,
    })
    .strict(),
  z.object({ type: z.literal("reveal_location"), locationId: NonEmptyString }).strict(),
  z.object({ type: z.literal("advance_phase"), phaseId: NonEmptyString }).strict(),
  z.object({ type: z.literal("reach_ending"), endingId: NonEmptyString }).strict(),
]);

export const LocationSchema = z
  .object({
    id: NonEmptyString,
    name: NonEmptyString,
    description: NonEmptyString,
    image: NonEmptyString.optional(),
    exits: z.array(NonEmptyString),
    visibleCharacterIds: z.array(NonEmptyString).default([]),
    itemIds: z.array(NonEmptyString).default([]),
  })
  .strict();

const InitialMemorySchema = z
  .object({
    summary: NonEmptyString,
    importance: z.number().int().min(0).max(100),
    credibility: z.number().int().min(0).max(100),
    tags: z.array(NonEmptyString),
  })
  .strict();

export const CharacterSchema = z
  .object({
    id: NonEmptyString,
    name: NonEmptyString,
    image: NonEmptyString.optional(),
    profile: NonEmptyString,
    goals: z.array(NonEmptyString).min(1),
    abilities: z.array(NonEmptyString),
    relationships: z.array(RelationshipSchema),
    initialLocationId: NonEmptyString,
    initialMemories: z.array(InitialMemorySchema),
  })
  .strict();

const PhoneCapabilitySchema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({ enabled: z.literal(true), index: NonEmptyString }).strict(),
]);

export const ManifestSchema = z
  .object({
    id: NonEmptyString,
    title: NonEmptyString,
    version: NonEmptyString,
    protagonist: ProtagonistSchema,
    initialLocationId: NonEmptyString,
    initialPhaseId: NonEmptyString,
    initialConfirmedLocationIds: z.array(NonEmptyString).min(1),
    capabilities: z
      .object({
        map: z.literal(true),
        inventory: z.boolean(),
        phone: PhoneCapabilitySchema,
      })
      .strict(),
    itemsFile: NonEmptyString,
    initialItemHolders: z
      .array(
        z
          .object({
            itemId: NonEmptyString,
            holder: z
              .object({
                type: z.enum(["player", "location", "character"]),
                id: NonEmptyString,
              })
              .strict(),
          })
          .strict(),
      )
      .default([]),
    assets: z.array(NonEmptyString),
  })
  .strict();

const HolderSchema = z
  .object({
    type: z.enum(["player", "location", "character"]),
    id: NonEmptyString,
  })
  .strict();

export const ItemSchema = z
  .object({
    id: NonEmptyString,
    name: NonEmptyString,
    description: NonEmptyString,
    initialHolder: HolderSchema,
    actions: z.array(z.enum(["inspect", "take", "drop", "use"])),
    useTargets: z.array(NonEmptyString).min(1).optional(),
    useOutcomes: z
      .array(
        z
          .object({
            targetId: NonEmptyString.optional(),
            conditions: z.array(ConditionSchema),
            effects: z.array(EffectSchema),
            narrative: z.array(NonEmptyString),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

export const ItemsSchema = z.array(ItemSchema);

const BlockedActorSchema = z
  .object({
    characterId: NonEmptyString,
    alternateBeatId: NonEmptyString.optional(),
    alternateEventId: NonEmptyString.optional(),
  })
  .strict()
  .refine(
    ({ alternateBeatId, alternateEventId }) =>
      Number(alternateBeatId !== undefined) + Number(alternateEventId !== undefined) === 1,
    { message: "blocked actor requires exactly one alternate beat or event" },
  );

export const BeatSchema = z
  .object({
    id: NonEmptyString,
    image: NonEmptyString.optional(),
    conditions: z.array(ConditionSchema),
    effects: z.array(EffectSchema),
    narrative: z.array(NonEmptyString),
    blockedActors: z.array(BlockedActorSchema).default([]),
  })
  .strict();

export const EventSchema = z
  .object({
    id: DirectorId,
    image: NonEmptyString.optional(),
    summary: NonEmptyString.max(MAX_DIRECTOR_EVENT_SUMMARY_LENGTH),
    actorIds: z.array(DirectorId).max(MAX_EVENT_ACTOR_IDS),
    conditions: z.array(ConditionSchema),
    effects: z.array(EffectSchema),
    narrative: z.array(NonEmptyString),
  })
  .strict();

const LocationIndexEntrySchema = z
  .object({
    id: NonEmptyString,
    file: NonEmptyString,
    name: NonEmptyString,
    exits: z.array(NonEmptyString),
  })
  .strict();

export const WorldIndexSchema = z
  .object({
    formalMapImage: NonEmptyString.optional(),
    locations: z.array(LocationIndexEntrySchema),
  })
  .strict();

const CharacterIndexEntrySchema = z
  .object({
    id: NonEmptyString,
    file: NonEmptyString,
    initialLocationId: NonEmptyString,
  })
  .strict();

export const CharacterIndexSchema = z
  .object({
    characters: z.array(CharacterIndexEntrySchema),
  })
  .strict();

const StoryChunkIndexEntrySchema = z
  .object({
    id: NonEmptyString,
    file: NonEmptyString,
    phaseId: NonEmptyString,
    locationId: NonEmptyString.optional(),
    requiredFlags: z.array(NonEmptyString).default([]),
    minTurn: z.number().int().min(0).optional(),
    maxTurn: z.number().int().min(0).optional(),
  })
  .strict();

const BeatIndexEntrySchema = StoryChunkIndexEntrySchema.extend({
  requiresBeatIds: z.array(NonEmptyString).default([]),
}).strict();

const EventIndexEntrySchema = StoryChunkIndexEntrySchema.extend({
  id: DirectorId,
  actorIds: z.array(DirectorId).max(MAX_EVENT_ACTOR_IDS).default([]),
  forced: z.boolean().default(false),
  blockedGoalTags: z.array(NonEmptyString).default([]),
  trigger: z
    .discriminatedUnion("type", [
      z
        .object({
          type: z.literal("stagnation"),
          afterTurns: z.number().int().positive(),
        })
        .strict(),
      z.object({ type: z.literal("phase_entry") }).strict(),
      z
        .object({
          type: z.literal("blocked_goal"),
          goalId: NonEmptyString,
        })
        .strict(),
      z
        .object({
          type: z.literal("random"),
          weight: z.number().int().positive(),
        })
        .strict(),
    ])
    .optional(),
  repeatable: z.boolean().default(false),
}).strict();

const EndingIndexEntrySchema = z
  .object({
    id: NonEmptyString,
    title: NonEmptyString,
    requiresBeatIds: z.array(NonEmptyString),
  })
  .strict();

const RecoveryGoalIndexEntrySchema = z
  .object({
    goalId: NonEmptyString,
    blockedWhenFlag: NonEmptyString,
    blockedCharacterIds: z
      .array(DirectorId)
      .min(1)
      .max(MAX_EVENT_ACTOR_IDS),
    recoveryEventIds: z
      .array(DirectorId)
      .min(1)
      .max(MAX_DIRECTOR_CANDIDATE_EVENTS),
    maxRecoveryAttempts: z.number().int().positive(),
    alternateEventId: DirectorId,
  })
  .strict()
  .superRefine(({ blockedCharacterIds, recoveryEventIds, alternateEventId }, context) => {
    if (new Set(blockedCharacterIds).size !== blockedCharacterIds.length) {
      context.addIssue({
        code: "custom",
        message: "blocked character IDs must be unique",
        path: ["blockedCharacterIds"],
      });
    }
    if (new Set(recoveryEventIds).size !== recoveryEventIds.length) {
      context.addIssue({
        code: "custom",
        message: "recovery event IDs must be unique",
        path: ["recoveryEventIds"],
      });
    }
    if (recoveryEventIds.includes(alternateEventId)) {
      context.addIssue({
        code: "custom",
        message: "alternate event must not be a recovery event",
        path: ["alternateEventId"],
      });
    }
  });

export const StoryIndexSchema = z
  .object({
    phases: z.array(z.object({ id: NonEmptyString }).strict()),
    beats: z.array(BeatIndexEntrySchema),
    events: z.array(EventIndexEntrySchema),
    recoveryGoals: z.array(RecoveryGoalIndexEntrySchema).default([]),
    endings: z.array(EndingIndexEntrySchema).default([]),
  })
  .strict();

const PhoneContactSchema = z
  .object({
    id: NonEmptyString,
    name: NonEmptyString,
    callable: z.boolean(),
    messageable: z.boolean(),
  })
  .strict();

const PhonePageIndexEntrySchema = z
  .object({
    id: NonEmptyString,
    file: NonEmptyString,
    title: NonEmptyString,
    snippet: NonEmptyString,
    keywords: z.array(NonEmptyString),
    conditions: z.array(ConditionSchema).default([]),
  })
  .strict();

export const PhoneIndexSchema = z
  .object({
    browser: z.boolean(),
    contacts: z.array(PhoneContactSchema),
    pages: z.array(PhonePageIndexEntrySchema),
  })
  .strict();

export const PhonePageSchema = z
  .object({
    id: NonEmptyString,
    title: NonEmptyString,
    body: NonEmptyString,
  })
  .strict();

export type Condition = z.infer<typeof ConditionSchema>;
export type Effect = z.infer<typeof EffectSchema>;
export type LocationDefinition = z.infer<typeof LocationSchema>;
export type CharacterDefinition = z.infer<typeof CharacterSchema>;
export type ProtagonistDefinition = z.infer<typeof ProtagonistSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;
export type ItemDefinition = z.infer<typeof ItemSchema>;
export type BeatDefinition = z.infer<typeof BeatSchema>;
export type EventDefinition = z.infer<typeof EventSchema>;
export type WorldIndex = z.infer<typeof WorldIndexSchema>;
export type CharacterIndex = z.infer<typeof CharacterIndexSchema>;
export type StoryIndex = z.infer<typeof StoryIndexSchema>;
export type PhoneIndex = z.infer<typeof PhoneIndexSchema>;
export type PhonePage = z.infer<typeof PhonePageSchema>;
