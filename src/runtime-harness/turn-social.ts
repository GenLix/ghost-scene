import type { Database } from "bun:sqlite";

import type { MemoryRecord, WorldEvent } from "../contracts";
import { privateMemoryTags, stagePerceptions } from "../core/perception";
import { applyEffects, scriptedReply } from "../core/rules";
import { createSqliteStore } from "../store/sqlite-store";
import type { StoryRepository } from "../story/repository";
import {
  applyMutations,
  blockedCharacterIds,
  cloneRun,
  compareIds,
  eventWitnesses,
  isScriptedCharacter,
  type ProjectedWorld,
} from "./turn-world";

export function deriveStance(trust: number, suspicion: number): string {
  if (trust >= 4 && suspicion <= 2) return "trusting";
  if (suspicion >= 5) return "suspicious";
  if (trust <= -3) return "hostile";
  if (trust >= 1) return "friendly";
  return "neutral";
}

export async function handleScriptedNpcTurn(input: {
  story: StoryRepository;
  world: ProjectedWorld;
  anchoredCharacterId: string | undefined;
  narrative: string[];
  events: WorldEvent[];
  stagedPerceptions: MemoryRecord[];
  seenMutations: Map<string, string>;
  scriptedSpeechEventIds: Set<string>;
}): Promise<boolean> {
  const {
    story,
    world,
    anchoredCharacterId,
    narrative,
    events,
    stagedPerceptions,
    seenMutations,
    scriptedSpeechEventIds,
  } = input;

  if (!anchoredCharacterId || !isScriptedCharacter(story, anchoredCharacterId)) {
    return false;
  }

  const scriptedDef = await story.loadCharacter(anchoredCharacterId);
  const { replyText, channel, effects } = scriptedReply(
    world.run, scriptedDef, events[0]!, world.relationships,
  );
  applyMutations(story, world, applyEffects(world.run, effects), seenMutations);
  const spokeEvent: WorldEvent = {
    id: `${world.run.id}:${world.run.turn + 1}:speech:${scriptedDef.id}`,
    type: "character.spoke",
    actorId: scriptedDef.id,
    text: replyText,
    channel,
  };
  events.push(spokeEvent);
  scriptedSpeechEventIds.add(spokeEvent.id);
  narrative.push(`${scriptedDef.name}: ${replyText}`);
  stagedPerceptions.push(
    ...stagePerceptions(
      world.run.turn + 1,
      spokeEvent,
      await eventWitnesses(story, world.run, spokeEvent),
    ),
  );
  return true;
}

export async function applyScheduledRelocations(input: {
  story: StoryRepository;
  world: ProjectedWorld;
  nextTimeOfDay: string | undefined;
  periodChanged: boolean;
  anchoredCharacterId: string | undefined;
  events: WorldEvent[];
  relocationEventIds: Set<string>;
  stagedPerceptions: MemoryRecord[];
}): Promise<void> {
  const {
    story,
    world,
    nextTimeOfDay,
    periodChanged,
    anchoredCharacterId,
    events,
    relocationEventIds,
    stagedPerceptions,
  } = input;

  if (!periodChanged || !nextTimeOfDay || world.run.endingId) return;

  const blockedNow = new Set(blockedCharacterIds(story, world.run));
  for (const entry of story.characterIndex.characters) {
    if (entry.mode === "scripted" || !entry.schedule) continue;
    if (blockedNow.has(entry.id) || entry.id === anchoredCharacterId) continue;
    const slot = entry.schedule.find((s) => s.period === nextTimeOfDay);
    if (!slot) continue;
    const from = world.run.characterLocations[entry.id];
    if (!from || from === slot.locationId) continue;
    const beforeRun = cloneRun(world.run);
    await story.loadLocation(from);
    await story.loadLocation(slot.locationId);
    world.run.characterLocations[entry.id] = slot.locationId;
    const schedEvent: WorldEvent = {
      id: `${world.run.id}:${world.run.turn + 1}:schedule:${entry.id}`,
      type: "schedule.relocated",
      actorId: entry.id,
      from,
      to: slot.locationId,
    };
    events.push(schedEvent);
    relocationEventIds.add(schedEvent.id);
    stagedPerceptions.push(
      ...stagePerceptions(
        world.run.turn + 1,
        schedEvent,
        await eventWitnesses(story, beforeRun, schedEvent, world.run),
      ),
    );
  }
}

interface ShareableMemory {
  id: string;
  event_id: string;
  summary: string;
  is_secret: number;
}

function shareMemories(input: {
  db: Database;
  runId: string;
  locationId: string;
  turn: number;
  actorIds: string[];
  bystanderIds: string[];
  channel: "exchange" | "gossip";
  allowSecrets: boolean;
}): MemoryRecord[] {
  const { db, runId, locationId, turn, actorIds, bystanderIds, channel, allowSecrets } = input;
  if (actorIds.length < 2) return [];
  const gossip = channel === "gossip";
  const candidates = db.query<ShareableMemory, (string | number)[]>(
    `SELECT m.id, m.event_id, m.summary,
       EXISTS (SELECT 1 FROM memory_tags WHERE memory_id = m.id AND tag = 'secret') AS is_secret
     FROM memories m INDEXED BY idx_memory_active
     WHERE m.run_id = ? AND m.character_id = ? AND m.archived = 0
       AND m.kind IN ('experienced', 'witnessed') AND m.importance >= ?
       AND NOT EXISTS (
         SELECT 1 FROM memory_tags WHERE memory_id = m.id
           AND tag IN (${privateMemoryTags.map(() => "?").join(", ")})
       )
       AND (? = 1 OR is_secret = 0)
       AND (? = 1 OR m.event_id NOT LIKE '%:npc_interaction:%')
     ORDER BY is_secret DESC, (m.location_id != ?) DESC,
       m.importance DESC, m.turn DESC, m.id ASC`,
  );
  // Every witness has their own memory ID, but all copies describe one event.
  // Check archived copies as well so compaction never reopens a transfer.
  const known = db.query<{ found: number }, { run: string; event: string; listener: string }>(
    `SELECT 1 AS found FROM memories source JOIN memories received
       ON received.run_id = source.run_id AND received.character_id = $listener
       AND received.event_id IN (
         source.event_id, 'hearsay:' || source.id,
         'exchange:' || source.id || ':to:' || $listener,
         'gossip:' || source.id || ':to:' || $listener,
         'eavesdrop:' || source.id || ':by:' || $listener
       )
     WHERE source.run_id = $run AND source.event_id = $event LIMIT 1`,
  );
  const transfers: MemoryRecord[] = [];
  const heard = new Map<string, Set<string>>();
  function alreadyKnown(listener: string, event: string): boolean {
    return heard.get(listener)?.has(event) === true ||
      !!known.get({ run: runId, event, listener });
  }
  function share(
    source: ShareableMemory,
    speaker: string,
    listener: string,
    method: "exchange" | "gossip" | "eavesdrop",
  ): void {
    const secret = source.is_secret === 1;
    const overheard = method === "eavesdrop";
    const label = gossip ? "听闻" : overheard ? "偷听获知" : secret ? "密谈获知" : "交换情报";
    const events = heard.get(listener) ?? new Set<string>();
    events.add(source.event_id);
    heard.set(listener, events);
    transfers.push({
      id: `${method}:${runId}:${speaker}:${listener}:${source.id}`,
      characterId: listener,
      eventId: `${method}:${source.id}:${overheard ? "by" : "to"}:${listener}`,
      kind: "hearsay",
      sourceCharacterId: speaker,
      turn,
      locationId,
      summary: `${label}（来自 ${speaker}）：${source.summary.slice(0, 180)}`,
      importance: gossip ? 55 : secret ? 75 : overheard ? 60 : 65,
      credibility: gossip ? 60 : overheard ? 55 : 65,
      tags: [
        ...(overheard ? ["eavesdropped"] : []),
        gossip ? "gossip" : "memory_exchange",
        ...(secret ? ["secret"] : []),
        speaker, locationId,
      ],
    });
  }

  for (const speaker of actorIds) {
    const choices = candidates.all(
      runId, speaker, gossip ? 70 : 60, ...privateMemoryTags,
      Number(allowSecrets), Number(gossip), gossip ? locationId : "",
    );
    for (const listener of actorIds) {
      if (speaker === listener) continue;
      const source = choices.find((m) => !alreadyKnown(listener, m.event_id));
      if (!source) continue;
      share(source, speaker, listener, channel);
      for (const bystander of bystanderIds) {
        if (!alreadyKnown(bystander, source.event_id)) {
          share(source, speaker, bystander, "eavesdrop");
        }
      }
    }
  }
  if (transfers.length) createSqliteStore(db).insertMemories(runId, transfers);
  return transfers;
}

export function spreadControlledGossip(
  db: Database,
  story: StoryRepository,
  world: ProjectedWorld,
  turn: number,
): MemoryRecord[] {
  const aiByLocation = new Map<string, string[]>();
  for (const [id, location] of Object.entries(world.run.characterLocations)) {
    if (isScriptedCharacter(story, id)) continue;
    const residents = aiByLocation.get(location) ?? [];
    residents.push(id);
    aiByLocation.set(location, residents);
  }
  return [...aiByLocation].flatMap(([locationId, residents]) => shareMemories({
    db, runId: world.run.id, locationId, turn,
    actorIds: residents.sort(compareIds), bystanderIds: [],
    channel: "gossip", allowSecrets: false,
  }));
}

export function exchangeMemoriesForInteraction(
  db: Database,
  story: StoryRepository,
  runId: string,
  turn: number,
  event: Extract<WorldEvent, { type: "npc.interaction" }>,
  perceptions: MemoryRecord[],
): MemoryRecord[] {
  const actors = new Set(event.actorIds.filter((id) => !isScriptedCharacter(story, id)));
  const bystanders = event.eavesdropped
    ? perceptions.filter((m) => m.eventId === event.id && !actors.has(m.characterId))
        .map((m) => m.characterId)
    : [];
  return shareMemories({
    db, runId, turn, locationId: event.locationId,
    actorIds: [...actors].sort(compareIds), bystanderIds: bystanders,
    channel: "exchange", allowSecrets: event.allowSecrets === true,
  });
}
