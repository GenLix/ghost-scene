import type { Database } from "bun:sqlite";

import type { JsonModel } from "../ai/call-json";
import type {
  CharacterState,
  EntityLedgerEntry,
  MemoryRecord,
  PlayerAction,
  WorldEvent,
} from "../contracts";
import { retrieveMemories, stagePerceptions } from "../core/perception";
import {
  applyNpcAction,
  validateNpcAction,
  type RuleContext,
} from "../core/rules";
import { previewCharacterInitialization } from "../store/runs";
import type { SqliteGameStore } from "../store/sqlite-store";
import type { StoryRepository } from "../story/repository";
import type { CharacterDefinition, LocationDefinition } from "../story/schema";
import type { TurnMetrics } from "./metrics";
import { decideNpc, type NpcDecision, type NpcInput } from "./npc";
import type { WorldSlice } from "./retrieve";
import { errorCode, measuredModel } from "./turn-events";
import { deriveStance } from "./turn-social";
import {
  compareIds,
  eventWitnesses,
  parseStateJson,
  visibleWitnesses,
  type ProjectedWorld,
} from "./turn-world";

export interface LoadedNpc {
  definition: CharacterDefinition;
  state: CharacterState;
  location: LocationDefinition;
  memories: MemoryRecord[];
  initialMemories: MemoryRecord[];
  needsInitialization: boolean;
  allowedActions: PlayerAction[];
}

function loadCharacterState(
  db: Database,
  runId: string,
  characterId: string,
  locationId: string,
) {
  const row = db
    .query<{ state_json: string; initialized: number }, [string, string]>(
      "SELECT state_json, initialized FROM characters WHERE run_id = ? AND character_id = ?",
    )
    .get(runId, characterId);
  if (!row) throw new Error("CHARACTER_NOT_FOUND");
  const values = parseStateJson(row.state_json, "INVALID_CHARACTER_STATE");
  return {
    state: { characterId, locationId, values },
    initialized: row.initialized === 1,
  };
}

export async function loadNpc(
  db: Database,
  story: StoryRepository,
  world: ProjectedWorld,
  characterId: string,
  stagedPerceptions: MemoryRecord[],
  memoryTags: string[],
  queryText: string | undefined,
  sliceCharacter?: WorldSlice["characters"][number],
  anchored = false,
): Promise<LoadedNpc> {
  const definition =
    sliceCharacter?.definition ?? (await story.loadCharacter(characterId));
  const locationId = world.run.characterLocations[characterId];
  if (!locationId) throw new Error("CHARACTER_NOT_FOUND");
  const loadedState = loadCharacterState(db, world.run.id, characterId, locationId);
  const initialization = previewCharacterInitialization(
    db,
    world.run.id,
    characterId,
    definition,
  );
  const privatePerceptions = stagedPerceptions.filter(
    (memory) => memory.characterId === characterId,
  );
  const location = await story.loadLocation(locationId);
  const perceivedLocation = {
    ...location,
    visibleCharacterIds: location.visibleCharacterIds.filter(
      (id) => world.run.characterLocations[id] === locationId,
    ),
    itemIds: Object.entries(world.run.itemHolders)
      .filter(
        ([, holder]) =>
          holder.type === "location" && holder.id === locationId,
      )
      .map(([itemId]) => itemId)
      .sort(compareIds),
  };
  const olderMemories = [
    ...retrieveMemories(db, {
      runId: world.run.id,
      characterId,
      tags: memoryTags,
      locationId,
      ...(queryText ? { queryText } : {}),
      limit: 20,
    }),
    ...(sliceCharacter?.memories ?? []),
  ];
  const memories: MemoryRecord[] = [];
  const seenMemoryIds = new Set<string>();
  for (const memory of [...privatePerceptions, ...initialization.memories]) {
    if (seenMemoryIds.has(memory.id)) continue;
    seenMemoryIds.add(memory.id);
    memories.push(memory);
  }
  let olderCount = 0;
  for (const memory of olderMemories) {
    if (seenMemoryIds.has(memory.id)) continue;
    seenMemoryIds.add(memory.id);
    memories.push(memory);
    olderCount += 1;
    if (olderCount === 20) break;
  }
  return {
    definition,
    state: loadedState.state,
    location: perceivedLocation,
    memories,
    initialMemories: initialization.memories,
    needsInitialization: !initialization.initialized,
    allowedActions: [
      { type: "wait" },
      ...(anchored ||
      story.storyIndex.recoveryGoals.some(
        (goal) =>
          world.run.flags[goal.blockedWhenFlag] === true &&
          goal.blockedCharacterIds.includes(characterId),
      )
        ? []
        : [...location.exits]
            .sort(compareIds)
            .map((to) => ({ type: "move" as const, to }))),
    ],
  };
}

async function decideNpcWithMetrics(
  input: NpcInput,
  model: JsonModel,
  metrics: TurnMetrics,
) {
  let responded = false;
  try {
    return await decideNpc(
      input,
      measuredModel(model, metrics, input.character.id, () => {
        responded = true;
      }),
    );
  } catch (error) {
    if (responded) {
      metrics.rejectedProposals.push({
        source: "npc",
        code: errorCode(error),
      });
    }
    throw error;
  }
}

export async function decideAffectedNpcs(input: {
  story: StoryRepository;
  store: SqliteGameStore;
  world: ProjectedWorld;
  npcs: LoadedNpc[];
  action: PlayerAction;
  rootEventId: string;
  stagedPerceptions: MemoryRecord[];
  nextTimeOfDay: string | undefined;
  model: JsonModel;
  metrics?: TurnMetrics;
}): Promise<NpcDecision[]> {
  const {
    story,
    store,
    world,
    npcs,
    action,
    rootEventId,
    stagedPerceptions,
    nextTimeOfDay,
    model,
    metrics,
  } = input;
  const nextTurn = world.run.turn + 1;
  const playerHeldItemIds = Object.entries(world.run.itemHolders)
    .filter(([, holder]) => holder.type === "player")
    .map(([id]) => id)
    .sort(compareIds);

  const buildNpcInput = (npc: LoadedNpc): NpcInput => {
    const stageDirection =
      world.stagedDirections.find(
        (entry) => entry.characterId === npc.definition.id,
      ) ??
      store.getActiveCharacterDirection(
        world.run.id,
        npc.definition.id,
        nextTurn,
      );
    const entityLedger = store.listEntityLedger(world.run.id, npc.definition.id);
    const playerLedger = entityLedger.find((entry) => entry.entityId === "player");
    const isRemoteTarget =
      (action.type === "phone.call" ||
        action.type === "phone.message" ||
        action.type === "item.communicate") &&
      action.characterId === npc.definition.id;
    const playerInSameLocation =
      world.run.currentLocationId === npc.location.id;
    const knownEntities = [
      ...new Set([
        "player",
        ...npc.definition.relationships.map(({ characterId }) => characterId),
        ...npc.location.visibleCharacterIds,
        ...npc.location.itemIds,
        npc.location.id,
        ...entityLedger.map(({ entityId }) => entityId),
      ]),
    ].sort(compareIds);
    return {
      protagonist: story.manifest.protagonist,
      character: npc.definition,
      state: npc.state,
      memories: npc.memories,
      location: npc.location,
      groundTruth: {
        turn: nextTurn,
        locationId: npc.location.id,
        presentCharacterIds: npc.location.visibleCharacterIds,
        visibleItemIds: npc.location.itemIds,
        sceneItemIds: npc.location.itemIds,
        ...(playerInSameLocation ? { playerHeldItemIds } : {}),
        interactionChannel: isRemoteTarget ? "remote" : "local",
        playerInSameLocation,
        ...(nextTimeOfDay ? { timeOfDay: nextTimeOfDay } : {}),
        relationshipWithPlayer: {
          trust: playerLedger?.trust ?? 0,
          suspicion: playerLedger?.suspicion ?? 0,
          stance: playerLedger?.stance ?? "neutral",
        },
      },
      ...(stageDirection ? { stageDirection } : {}),
      ...(entityLedger.length > 0 ? { entityLedger } : {}),
      knownEntities,
      ...(stagedPerceptions.some(
        (memory) =>
          memory.characterId === npc.definition.id &&
          memory.eventId === rootEventId,
      )
        ? { playerAction: action }
        : {}),
      allowedActions: npc.allowedActions,
    };
  };

  if (metrics) {
    const decisionResults = await Promise.allSettled(
      npcs.map((npc) => decideNpcWithMetrics(buildNpcInput(npc), model, metrics)),
    );
    const rejectedDecision = decisionResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejectedDecision) throw rejectedDecision.reason;
    return decisionResults.map(
      (result) => (result as PromiseFulfilledResult<NpcDecision>).value,
    );
  }
  return Promise.all(npcs.map((npc) => decideNpc(buildNpcInput(npc), model)));
}

export async function applyNpcDecisions(input: {
  story: StoryRepository;
  store: SqliteGameStore;
  world: ProjectedWorld;
  context: RuleContext;
  action: PlayerAction;
  npcs: LoadedNpc[];
  decisions: NpcDecision[];
  events: WorldEvent[];
  narrative: string[];
  stagedPerceptions: MemoryRecord[];
  metrics?: TurnMetrics;
}): Promise<{
  stagedMemories: MemoryRecord[];
  entityLedgerUpdates: EntityLedgerEntry[];
}> {
  const {
    story,
    store,
    world,
    context,
    action,
    npcs,
    decisions,
    events,
    narrative,
    stagedPerceptions,
    metrics,
  } = input;
  const runId = world.run.id;
  const nextTurn = world.run.turn + 1;
  const stagedMemories: MemoryRecord[] = [
    ...npcs.flatMap(({ initialMemories }) => initialMemories),
    ...stagedPerceptions,
  ];

  for (const [index, decision] of decisions.entries()) {
    if (!decision.proposedAction) continue;
    const npc = npcs[index]!;
    const validation = validateNpcAction(
      { characterId: decision.characterId, location: npc.location },
      decision.proposedAction,
    );
    if (!validation.ok) {
      metrics?.rejectedProposals.push({
        source: "npc",
        code: validation.code,
      });
      throw new Error(validation.code);
    }
    const event = applyNpcAction(
      { characterId: decision.characterId, location: npc.location },
      decision.proposedAction,
      `${runId}:${nextTurn}:npc:${decision.characterId}`,
    );
    if (event.type === "character.moved") {
      world.run.characterLocations[decision.characterId] = event.to;
    }
    events.push(event);
    stagedMemories.push(
      ...stagePerceptions(
        nextTurn,
        event,
        await eventWitnesses(story, world.run, event),
      ),
    );
  }

  const playerVisibleCharacterIds = new Set(
    decisions.some(({ speech }) => speech !== undefined)
      ? (
          await visibleWitnesses(
            story,
            world.run,
            world.run.currentLocationId,
          )
        ).map(({ characterId }) => characterId)
      : [],
  );

  const entityLedgerUpdates: EntityLedgerEntry[] = [];
  const stagedLedgerByKey = new Map<string, EntityLedgerEntry>();
  const stageLedgerFact = (
    characterId: string,
    entityId: string,
    defaultStance: string,
    fact: string,
  ): void => {
    const key = `${characterId}\0${entityId}`;
    const existing =
      stagedLedgerByKey.get(key) ??
      store
        .listEntityLedger(runId, characterId)
        .find((entry) => entry.entityId === entityId);
    const updated: EntityLedgerEntry = {
      characterId,
      entityId,
      stance: existing?.stance ?? defaultStance,
      ...(existing?.trust !== undefined ? { trust: existing.trust } : {}),
      ...(existing?.suspicion !== undefined
        ? { suspicion: existing.suspicion }
        : {}),
      knownFacts: [...(existing?.knownFacts ?? []), fact].slice(-4),
      updatedTurn: nextTurn,
    };
    stagedLedgerByKey.set(key, updated);
  };

  const rootEvent = events[0]!;
  if (rootEvent.type === "item.changed") {
    const itemDef = context.itemDefinitions.get(rootEvent.itemId);
    const itemLabel = itemDef
      ? `${itemDef.name}(${itemDef.id})`
      : rootEvent.itemId;
    const actorLabel =
      rootEvent.actorId === "player"
        ? `${story.manifest.protagonist.name}(player)`
        : rootEvent.actorId;
    const fact = `T${nextTurn}: ${actorLabel} ${rootEvent.action} ${itemLabel} @ ${context.currentLocation.name}`;
    for (const perception of stagedPerceptions) {
      if (perception.eventId !== rootEvent.id) continue;
      stageLedgerFact(
        perception.characterId,
        rootEvent.itemId,
        "witnessed",
        fact,
      );
    }
  }

  for (const event of events) {
    if (event.type !== "npc.interaction") continue;
    const fact = `T${nextTurn}: ${event.summary.slice(0, 140)}`;
    for (const perception of stagedPerceptions) {
      if (perception.eventId !== event.id) continue;
      const isParticipant = event.actorIds.includes(perception.characterId);
      for (const otherActorId of event.actorIds) {
        if (otherActorId === perception.characterId) continue;
        stageLedgerFact(
          perception.characterId,
          otherActorId,
          isParticipant ? "interacted" : "witnessed",
          fact,
        );
      }
    }
  }

  for (const entry of stagedLedgerByKey.values()) {
    entityLedgerUpdates.push(entry);
  }

  for (const [index, decision] of decisions.entries()) {
    if (decision.speech) {
      const isPhoneTarget =
        (action.type === "phone.call" ||
          action.type === "phone.message" ||
          action.type === "item.communicate") &&
        decision.characterId === action.characterId;
      const channel =
        isPhoneTarget &&
        (action.type === "phone.call" ||
          (action.type === "item.communicate" && action.mode === "call"))
          ? "phone.call"
          : isPhoneTarget &&
              (action.type === "phone.message" ||
                (action.type === "item.communicate" && action.mode === "message"))
            ? "phone.message"
            : "local";
      const event: WorldEvent = {
        id: `${runId}:${nextTurn}:speech:${decision.characterId}`,
        type: "character.spoke",
        actorId: decision.characterId,
        text: decision.speech,
        channel,
      };
      events.push(event);
      if (
        isPhoneTarget ||
        playerVisibleCharacterIds.has(decision.characterId)
      ) {
        narrative.push(`${npcs[index]!.definition.name}: ${decision.speech}`);
      }
      stagedMemories.push(
        ...stagePerceptions(
          nextTurn,
          event,
          await eventWitnesses(story, world.run, event),
        ),
      );
    }

    const existingPlayerLedger =
      decision.belief || decision.relationshipDelta
        ? store
            .listEntityLedger(runId, decision.characterId)
            .find(({ entityId }) => entityId === "player")
        : undefined;
    if (decision.belief) {
      const cause = [...stagedMemories]
        .reverse()
        .find(
          (memory) =>
            memory.characterId === decision.characterId &&
            memory.turn === nextTurn &&
            events.some(({ id }) => id === memory.eventId),
        );
      if (!cause) throw new Error("NPC_DECISION_WITHOUT_PERCEPTION");
      stagedMemories.push({
        id: `${runId}:${nextTurn}:belief:${decision.characterId}`,
        characterId: decision.characterId,
        eventId: cause.eventId,
        kind: "inference",
        turn: nextTurn,
        locationId: world.run.characterLocations[decision.characterId]!,
        summary: decision.belief.summary,
        importance: 60,
        credibility: 60,
        tags: [...new Set(decision.belief.tags)],
      });
    }
    if (decision.belief || decision.relationshipDelta) {
      const nextTrust = Math.max(
        -10,
        Math.min(
          10,
          (existingPlayerLedger?.trust ?? 0) +
            (decision.relationshipDelta?.trustDelta ?? 0),
        ),
      );
      const nextSuspicion = Math.max(
        0,
        Math.min(
          10,
          (existingPlayerLedger?.suspicion ?? 0) +
            (decision.relationshipDelta?.suspicionDelta ?? 0),
        ),
      );
      entityLedgerUpdates.push({
        characterId: decision.characterId,
        entityId: "player",
        stance: decision.relationshipDelta
          ? deriveStance(nextTrust, nextSuspicion)
          : (existingPlayerLedger?.stance ?? "observing"),
        trust: nextTrust,
        suspicion: nextSuspicion,
        knownFacts: [
          ...(existingPlayerLedger?.knownFacts ?? []),
          ...(decision.belief ? [decision.belief.summary.slice(0, 200)] : []),
        ].slice(-8),
        updatedTurn: nextTurn,
      });
    }
  }

  return { stagedMemories, entityLedgerUpdates };
}
