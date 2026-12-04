import { z } from "zod";

import {
  MAX_DIRECTOR_CANDIDATE_EVENTS,
  MAX_DIRECTOR_EVENT_SUMMARY_LENGTH,
  MAX_EVENT_ACTOR_IDS,
  MAX_STORY_ENTITY_ID_LENGTH,
} from "./limits";

const NonEmptyString = z.string().min(1);
export const StoryEntityIdSchema = NonEmptyString.max(
  MAX_STORY_ENTITY_ID_LENGTH,
).refine((value) => value.trim() === value);
const StoryEntityId = StoryEntityIdSchema;
export const RelationshipSchema = z
  .object({
    characterId: StoryEntityId,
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

export const HolderSchema = z
  .object({
    type: z.enum(["player", "location", "character"]),
    id: StoryEntityId,
  })
  .strict();

export const ConditionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("flag"), id: StoryEntityId, equals: z.boolean() }).strict(),
  z
    .object({
      type: z.literal("location"),
      characterId: StoryEntityId,
      locationId: StoryEntityId,
    })
    .strict(),
  z
    .object({
      type: z.literal("item_holder"),
      itemId: StoryEntityId,
      holderType: z.enum(["player", "location", "character"]),
      holderId: StoryEntityId,
    })
    .strict(),
  z
    .object({
      type: z.literal("relationship"),
      characterId: StoryEntityId,
      metric: z.enum(["trust", "suspicion"]),
      min: z.number().int().min(-10).max(10).optional(),
      max: z.number().int().min(-10).max(10).optional(),
    })
    .strict(),
]);

export const EffectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("set_flag"), id: StoryEntityId, value: z.boolean() }).strict(),
  z
    .object({
      type: z.literal("move_character"),
      characterId: StoryEntityId,
      locationId: StoryEntityId,
    })
    .strict(),
  z
    .object({
      type: z.literal("transfer_item"),
      itemId: StoryEntityId,
      to: HolderSchema,
    })
    .strict(),
  z.object({ type: z.literal("reveal_location"), locationId: StoryEntityId }).strict(),
  z.object({ type: z.literal("advance_phase"), phaseId: StoryEntityId }).strict(),
  z.object({ type: z.literal("reach_ending"), endingId: StoryEntityId }).strict(),
]);

export const LocationSchema = z
  .object({
    id: StoryEntityId,
    name: NonEmptyString,
    description: NonEmptyString,
    image: NonEmptyString.optional(),
    exits: z.array(StoryEntityId),
    visibleCharacterIds: z.array(StoryEntityId).default([]),
    itemIds: z.array(StoryEntityId).default([]),
  })
  .strict();

const InitialMemorySchema = z
  .object({
    summary: NonEmptyString,
    importance: z.number().int().min(0).max(100),
    credibility: z.number().int().min(0).max(100),
    tags: z.array(NonEmptyString),
    pinned: z.boolean().optional(),
  })
  .strict();

export const CharacterScheduleEntrySchema = z
  .object({
    period: NonEmptyString,
    locationId: StoryEntityId,
    activity: NonEmptyString.optional(),
  })
  .strict();

export const ScriptedRuleSchema = z
  .object({
    id: StoryEntityId,
    keywords: z.array(NonEmptyString).default([]),
    conditions: z.array(ConditionSchema).default([]),
    reply: NonEmptyString,
    effects: z.array(EffectSchema).default([]),
  })
  .strict();

export const ScriptedNpcConfigSchema = z
  .object({
    greeting: NonEmptyString,
    fallbackReply: NonEmptyString,
    rules: z.array(ScriptedRuleSchema).default([]),
  })
  .strict();

export const CharacterSchema = z
  .object({
    id: StoryEntityId,
    name: NonEmptyString,
    mode: z.enum(["ai", "scripted"]).optional(),
    image: NonEmptyString.optional(),
    publicDescription: NonEmptyString.optional(),
    profile: NonEmptyString,
    secrets: z.array(NonEmptyString).optional(),
    goals: z.array(NonEmptyString).min(1),
    abilities: z.array(NonEmptyString),
    relationships: z.array(RelationshipSchema),
    initialLocationId: StoryEntityId,
    initialMemories: z.array(InitialMemorySchema),
    schedule: z.array(CharacterScheduleEntrySchema).optional(),
    scripted: ScriptedNpcConfigSchema.optional(),
  })
  .strict();

const PhoneCapabilitySchema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({ enabled: z.literal(true), index: NonEmptyString }).strict(),
]);

export const DirectorCadenceSchema = z
  .object({
    onLocationChange: z.boolean().default(false),
    everyNActions: z.number().int().positive().optional(),
    onInteraction: z.boolean().default(false),
    onWait: z.boolean().default(false),
  })
  .strict();

export const TimeCycleSchema = z
  .object({
    periods: z.array(NonEmptyString).min(1),
    turnsPerPeriod: z.number().int().positive(),
  })
  .strict();

export const ManifestSchema = z
  .object({
    id: StoryEntityId,
    title: NonEmptyString,
    version: NonEmptyString,
    protagonist: ProtagonistSchema,
    initialLocationId: StoryEntityId,
    initialPhaseId: StoryEntityId,
    initialConfirmedLocationIds: z.array(StoryEntityId).min(1),
    capabilities: z
      .object({
        map: z.literal(true),
        inventory: z.boolean(),
        phone: PhoneCapabilitySchema.optional(),
      })
      .strict(),
    directorCadence: DirectorCadenceSchema.optional(),
    timeCycle: TimeCycleSchema.optional(),
    itemsFile: NonEmptyString,
    initialItemHolders: z
      .array(
        z
          .object({
            itemId: StoryEntityId,
            holder: z
              .object({
                type: z.enum(["player", "location", "character"]),
                id: StoryEntityId,
              })
              .strict(),
          })
          .strict(),
      )
      .default([]),
    assets: z.array(NonEmptyString),
  })
  .strict();

const ItemContactSchema = z
  .object({
    id: StoryEntityId,
    name: NonEmptyString,
    callable: z.boolean(),
    messageable: z.boolean(),
    callLabel: NonEmptyString.optional(),
    messageLabel: NonEmptyString.optional(),
  })
  .strict();

const ItemArchivePageEntrySchema = z
  .object({
    id: StoryEntityId,
    file: NonEmptyString,
    title: NonEmptyString,
    snippet: NonEmptyString,
    keywords: z.array(NonEmptyString),
    conditions: z.array(ConditionSchema).default([]),
  })
  .strict();

export const ItemCapabilitiesSchema = z
  .object({
    communicator: z
      .object({
        label: NonEmptyString.optional(),
        history: z.boolean().default(false),
        contacts: z.array(ItemContactSchema),
      })
      .strict()
      .optional(),
    archive: z
      .object({
        label: NonEmptyString.optional(),
        pages: z.array(ItemArchivePageEntrySchema),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ItemSchema = z
  .object({
    id: StoryEntityId,
    name: NonEmptyString,
    description: NonEmptyString,
    placement: z.enum(["portable", "scene"]).optional(),
    initialHolder: HolderSchema,
    actions: z.array(z.enum(["inspect", "take", "drop", "use"])),
    useTargets: z.array(StoryEntityId).min(1).optional(),
    useOutcomes: z
      .array(
        z
          .object({
            targetId: StoryEntityId.optional(),
            conditions: z.array(ConditionSchema),
            effects: z.array(EffectSchema),
            narrative: z.array(NonEmptyString),
          })
          .strict(),
      )
      .default([]),
    capabilities: ItemCapabilitiesSchema.optional(),
  })
  .strict();

export const ItemsSchema = z.array(ItemSchema);

const BlockedActorSchema = z
  .object({
    characterId: StoryEntityId,
    alternateBeatId: StoryEntityId.optional(),
    alternateEventId: StoryEntityId.optional(),
  })
  .strict()
  .refine(
    ({ alternateBeatId, alternateEventId }) =>
      Number(alternateBeatId !== undefined) + Number(alternateEventId !== undefined) === 1,
    { message: "blocked actor requires exactly one alternate beat or event" },
  );

export const BeatSchema = z
  .object({
    id: StoryEntityId,
    image: NonEmptyString.optional(),
    conditions: z.array(ConditionSchema),
    effects: z.array(EffectSchema),
    narrative: z.array(NonEmptyString),
    blockedActors: z.array(BlockedActorSchema).default([]),
  })
  .strict();

export const EventSchema = z
  .object({
    id: StoryEntityId,
    image: NonEmptyString.optional(),
    summary: NonEmptyString.max(MAX_DIRECTOR_EVENT_SUMMARY_LENGTH),
    actorIds: z.array(StoryEntityId).max(MAX_EVENT_ACTOR_IDS),
    conditions: z.array(ConditionSchema),
    effects: z.array(EffectSchema),
    narrative: z.array(NonEmptyString),
  })
  .strict()
  .superRefine(({ actorIds, effects }, context) => {
    const actors = new Set(actorIds);
    effects.forEach((effect, index) => {
      if (effect.type === "move_character" && !actors.has(effect.characterId)) {
        context.addIssue({
          code: "custom",
          message: "movement target must be an event actor",
          path: ["effects", index, "characterId"],
        });
      }
    });
  });

const LocationIndexEntrySchema = z
  .object({
    id: StoryEntityId,
    file: NonEmptyString,
    name: NonEmptyString,
    exits: z.array(StoryEntityId),
  })
  .strict();

export const WorldIndexSchema = z
  .object({
    formalMapImage: NonEmptyString.optional(),
    formalMapConditions: z.array(ConditionSchema).default([]),
    locations: z.array(LocationIndexEntrySchema),
  })
  .strict();

const CharacterIndexEntrySchema = z
  .object({
    id: StoryEntityId,
    file: NonEmptyString,
    initialLocationId: StoryEntityId,
    mode: z.enum(["ai", "scripted"]).optional(),
    schedule: z.array(CharacterScheduleEntrySchema).optional(),
  })
  .strict();

export const CharacterIndexSchema = z
  .object({
    characters: z.array(CharacterIndexEntrySchema),
  })
  .strict();

const StoryChunkIndexEntrySchema = z
  .object({
    id: StoryEntityId,
    file: NonEmptyString,
    phaseId: StoryEntityId,
    locationId: StoryEntityId.optional(),
    requiredFlags: z.array(StoryEntityId).default([]),
    minTurn: z.number().int().min(0).optional(),
    maxTurn: z.number().int().min(0).optional(),
  })
  .strict();

const BeatIndexEntrySchema = StoryChunkIndexEntrySchema.extend({
  requiresBeatIds: z.array(StoryEntityId).default([]),
}).strict();

const EventIndexEntrySchema = StoryChunkIndexEntrySchema.extend({
  id: StoryEntityId,
  actorIds: z.array(StoryEntityId).max(MAX_EVENT_ACTOR_IDS).default([]),
  forced: z.boolean().default(false),
  blockedGoalTags: z.array(StoryEntityId).default([]),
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
          goalId: StoryEntityId,
        })
        .strict(),
      z
        .object({
          type: z.literal("random"),
          weight: z.number().int().positive(),
          chance: z.number().int().min(1).max(100).optional(),
        })
        .strict(),
    ])
    .optional(),
  repeatable: z.boolean().default(false),
}).strict();

const EndingIndexEntrySchema = z
  .object({
    id: StoryEntityId,
    title: NonEmptyString,
    requiresBeatIds: z.array(StoryEntityId),
  })
  .strict();

const RecoveryGoalIndexEntrySchema = z
  .object({
    goalId: StoryEntityId,
    blockedWhenFlag: StoryEntityId,
    blockedCharacterIds: z
      .array(StoryEntityId)
      .min(1)
      .max(MAX_EVENT_ACTOR_IDS),
    recoveryEventIds: z
      .array(StoryEntityId)
      .min(1)
      .max(MAX_DIRECTOR_CANDIDATE_EVENTS),
    maxRecoveryAttempts: z.number().int().positive(),
    alternateEventId: StoryEntityId,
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
    phases: z.array(z.object({ id: StoryEntityId }).strict()),
    beats: z.array(BeatIndexEntrySchema),
    events: z.array(EventIndexEntrySchema),
    recoveryGoals: z.array(RecoveryGoalIndexEntrySchema).default([]),
    solutionFile: NonEmptyString.optional(),
    endings: z.array(EndingIndexEntrySchema).default([]),
  })
  .strict();

const PhoneContactSchema = z
  .object({
    id: StoryEntityId,
    name: NonEmptyString,
    callable: z.boolean(),
    messageable: z.boolean(),
  })
  .strict();

const PhonePageIndexEntrySchema = z
  .object({
    id: StoryEntityId,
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
    history: z.boolean().default(false),
    contacts: z.array(PhoneContactSchema),
    pages: z.array(PhonePageIndexEntrySchema),
  })
  .strict();

export const PhonePageSchema = z
  .object({
    id: StoryEntityId,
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
