import type { Database } from "bun:sqlite";

import type { MemoryRecord, PlayerAction, WorldEvent } from "../contracts";
import { stagePerceptions } from "../core/perception";
import { applyEffects, conditionsMatch } from "../core/rules";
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
  type RelationshipMap,
} from "./turn-world";

export function loadPlayerRelationships(
  db: Database,
  runId: string,
): RelationshipMap {
  const rows = db
    .query<
      { character_id: string; trust: number; suspicion: number; stance: string },
      [string]
    >(
      "SELECT character_id, trust, suspicion, stance FROM entity_ledger WHERE run_id = ? AND entity_id = 'player'",
    )
    .all(runId);
  return Object.fromEntries(
    rows.map((row) => [
      row.character_id,
      { trust: row.trust, suspicion: row.suspicion, stance: row.stance },
    ]),
  );
}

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
  action: PlayerAction;
  anchoredCharacterId: string | undefined;
  relationships: RelationshipMap;
  narrative: string[];
  events: WorldEvent[];
  stagedPerceptions: MemoryRecord[];
  seenMutations: Map<string, string>;
  scriptedSpeechEventIds: Set<string>;
}): Promise<boolean> {
  const {
    story,
    world,
    action,
    anchoredCharacterId,
    relationships,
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
  const scriptedCfg = scriptedDef.scripted;
  const rawText =
    action.type === "talk" || action.type === "phone.message"
      ? action.text
      : action.type === "item.communicate"
        ? (action.text ?? "")
        : "";
  const lowerText = rawText.trim().toLowerCase();
  const matchedRule = scriptedCfg?.rules.find(
    (rule) =>
      conditionsMatch(world.run, rule.conditions, relationships) &&
      (rule.keywords.length === 0 ||
        rule.keywords.some((kw) => lowerText.includes(kw.toLowerCase()))),
  );
  if (matchedRule && matchedRule.effects.length > 0) {
    applyMutations(
      story,
      world,
      applyEffects(world.run, matchedRule.effects),
      seenMutations,
    );
  }
  const replyText =
    matchedRule?.reply ??
    (lowerText.length === 0 || /^(你好|您好|在吗|hello|hi|嗨)/.test(lowerText)
      ? (scriptedCfg?.greeting ?? "请问有什么需要？")
      : (scriptedCfg?.fallbackReply ?? scriptedCfg?.greeting ?? "请直接说明来意。"));
  const isPhoneChannel =
    action.type === "phone.call" ||
    action.type === "phone.message" ||
    action.type === "item.communicate";
  const channel =
    isPhoneChannel &&
    (action.type === "phone.call" ||
      (action.type === "item.communicate" && action.mode === "call"))
      ? "phone.call"
      : isPhoneChannel
        ? "phone.message"
        : "local";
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

export function spreadControlledGossip(
  db: Database,
  story: StoryRepository,
  world: ProjectedWorld,
  turn: number,
): void {
  const aiByLocation = new Map<string, string[]>();
  for (const [characterId, locationId] of Object.entries(
    world.run.characterLocations,
  )) {
    if (isScriptedCharacter(story, characterId)) continue;
    const list = aiByLocation.get(locationId) ?? [];
    list.push(characterId);
    aiByLocation.set(locationId, list);
  }
  const store = createSqliteStore(db);
  for (const [locationId, residents] of aiByLocation.entries()) {
    if (residents.length < 2) continue;
    const sorted = [...residents].sort(compareIds);
    for (const speakerId of sorted) {
      for (const listenerId of sorted) {
        if (listenerId === speakerId) continue;
        const candidate = db
          .query<
            { id: string; summary: string },
            [string, string, string, string, string]
          >(
            `SELECT m.id, m.summary
             FROM memories m
             WHERE m.run_id = ? AND m.character_id = ?
               AND m.archived = 0
               AND m.kind IN ('experienced', 'witnessed')
               AND m.importance >= 70
               AND m.event_id NOT LIKE 'gossip:%'
               AND NOT EXISTS (
                 SELECT 1 FROM memory_tags t
                 WHERE t.memory_id = m.id AND t.tag = 'secret'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM memories l
                 WHERE l.run_id = m.run_id AND l.character_id = ?
                   AND (
                     l.event_id = m.event_id
                     OR l.event_id = ('gossip:' || m.id || ':to:' || ?)
                   )
               )
             ORDER BY
               CASE WHEN m.location_id != ? THEN 1 ELSE 0 END DESC,
               m.importance DESC,
               m.turn DESC
             LIMIT 1`,
          )
          .get(world.run.id, speakerId, listenerId, listenerId, locationId);
        if (!candidate) continue;
        const gossipEventId = `gossip:${candidate.id}:to:${listenerId}`;
        store.insertMemories(world.run.id, [
          {
            id: `gossip:${world.run.id}:${speakerId}:${listenerId}:${candidate.id}`,
            characterId: listenerId,
            eventId: gossipEventId,
            kind: "hearsay",
            sourceCharacterId: speakerId,
            turn,
            locationId,
            summary: `听闻（来自 ${speakerId}）：${candidate.summary.slice(0, 180)}`,
            importance: 55,
            credibility: 60,
            tags: ["gossip", speakerId, locationId],
          },
        ]);
      }
    }
  }
}

export function exchangeMemoriesForInteraction(input: {
  db: Database;
  story: StoryRepository;
  runId: string;
  locationId: string;
  actorIds: string[];
  bystanderIds: string[];
  turn: number;
  allowSecrets: boolean;
  eavesdropped: boolean;
}): void {
  const {
    db,
    story,
    runId,
    locationId,
    actorIds,
    bystanderIds,
    turn,
    allowSecrets,
    eavesdropped,
  } = input;
  const aiActors = [...new Set(actorIds)]
    .filter((id) => !isScriptedCharacter(story, id))
    .sort(compareIds);
  if (aiActors.length < 2) return;
  const actorSet = new Set(aiActors);
  const aiBystanders = [...new Set(bystanderIds)]
    .filter((id) => !actorSet.has(id) && !isScriptedCharacter(story, id))
    .sort(compareIds);

  const store = createSqliteStore(db);
  for (const speakerId of aiActors) {
    for (const listenerId of aiActors) {
      if (listenerId === speakerId) continue;
      const candidate = db
        .query<
          { id: string; summary: string; is_secret: number },
          [string, string, number, string, string]
        >(
          `SELECT
             m.id,
             m.summary,
             EXISTS (
               SELECT 1 FROM memory_tags t
               WHERE t.memory_id = m.id AND t.tag = 'secret'
             ) AS is_secret
           FROM memories m
           WHERE m.run_id = ? AND m.character_id = ?
             AND m.archived = 0
             AND m.kind IN ('experienced', 'witnessed')
             AND m.importance >= 60
             AND m.event_id NOT LIKE 'gossip:%'
             AND m.event_id NOT LIKE 'exchange:%'
             AND m.event_id NOT LIKE 'eavesdrop:%'
             AND m.event_id NOT LIKE '%:npc_interaction:%'
             AND NOT EXISTS (
               SELECT 1 FROM memory_tags t
               WHERE t.memory_id = m.id AND t.tag = 'private_only'
             )
             AND (
               ? = 1
               OR NOT EXISTS (
                 SELECT 1 FROM memory_tags t
                 WHERE t.memory_id = m.id AND t.tag = 'secret'
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM memories l
               WHERE l.run_id = m.run_id AND l.character_id = ?
                 AND (
                   l.event_id = m.event_id
                   OR l.event_id = ('exchange:' || m.id || ':to:' || ?)
                 )
             )
           ORDER BY is_secret DESC, m.importance DESC, m.turn DESC
           LIMIT 1`,
        )
        .get(runId, speakerId, allowSecrets ? 1 : 0, listenerId, listenerId);
      if (!candidate) continue;
      const isSecret = candidate.is_secret === 1;
      const exchangeEventId = `exchange:${candidate.id}:to:${listenerId}`;
      const baseTags = [
        "memory_exchange",
        ...(isSecret ? ["secret"] : []),
        speakerId,
        locationId,
      ];
      store.insertMemories(runId, [
        {
          id: `exchange:${runId}:${speakerId}:${listenerId}:${candidate.id}`,
          characterId: listenerId,
          eventId: exchangeEventId,
          kind: "hearsay",
          sourceCharacterId: speakerId,
          turn,
          locationId,
          summary: `${isSecret ? "密谈获知" : "交换情报"}（来自 ${speakerId}）：${candidate.summary.slice(0, 180)}`,
          importance: isSecret ? 75 : 65,
          credibility: 65,
          tags: baseTags,
        },
      ]);

      if (eavesdropped && aiBystanders.length > 0) {
        for (const bystanderId of aiBystanders) {
          const alreadyHeard = db
            .query<{ c: number }, [string, string, string, string]>(
              `SELECT count(*) AS c FROM memories
               WHERE run_id = ? AND character_id = ?
                 AND (event_id = ? OR event_id = ?)`,
            )
            .get(
              runId,
              bystanderId,
              `eavesdrop:${candidate.id}:by:${bystanderId}`,
              `exchange:${candidate.id}:to:${bystanderId}`,
            );
          if ((alreadyHeard?.c ?? 0) > 0) continue;
          store.insertMemories(runId, [
            {
              id: `eavesdrop:${runId}:${speakerId}:${bystanderId}:${candidate.id}`,
              characterId: bystanderId,
              eventId: `eavesdrop:${candidate.id}:by:${bystanderId}`,
              kind: "hearsay",
              sourceCharacterId: speakerId,
              turn,
              locationId,
              summary: `偷听获知（来自 ${speakerId}）：${candidate.summary.slice(0, 180)}`,
              importance: isSecret ? 75 : 60,
              credibility: 55,
              tags: ["eavesdropped", ...baseTags],
            },
          ]);
        }
      }
    }
  }
}
