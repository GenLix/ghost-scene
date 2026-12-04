import type { Database } from "bun:sqlite";

import type { MemoryKind, MemoryRecord, WorldEvent } from "../contracts";
import { indexMemoryForSearch } from "../store/database";
import { buildFtsMatchQuery } from "../store/tokenize";

export interface MemoryQuery {
  runId: string;
  characterId: string;
  tags: string[];
  locationId: string;
  queryText?: string;
  limit: number;
}

interface MemoryRow {
  id: string;
  character_id: string;
  event_id: string;
  kind: MemoryKind;
  source_character_id: string | null;
  turn: number;
  location_id: string;
  summary: string;
  importance: number;
  credibility: number;
  pinned?: number;
  archived?: number;
}

function requireText(value: string, code: string): void {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(code);
}

function requireTurn(turn: number): void {
  if (!Number.isInteger(turn) || turn < 0) throw new Error("INVALID_MEMORY_TURN");
}

function requireCredibility(credibility: number): void {
  if (!Number.isInteger(credibility) || credibility < 0 || credibility > 100) {
    throw new Error("INVALID_MEMORY_CREDIBILITY");
  }
}

function uniqueTexts(values: string[], code: string): string[] {
  if (!Array.isArray(values)) throw new Error(code);
  for (const value of values) requireText(value, code);
  return [...new Set(values)];
}

function eventDetails(event: WorldEvent): { summary: string; tags: string[]; importance: number } {
  const tags: string[] = [event.type];
  let detail: string;
  let importance = 60;

  switch (event.type) {
    case "player.moved":
      tags.push(event.actorId);
      tags.push(event.from, event.to);
      detail = `${event.actorId} moved from ${event.from} to ${event.to}`;
      break;
    case "player.spoke":
      tags.push(event.actorId);
      tags.push(event.characterId);
      detail = `${event.actorId} spoke to ${event.characterId}: ${event.text}`;
      break;
    case "player.inspected":
      tags.push(event.actorId);
      tags.push(event.targetId);
      detail = `${event.actorId} inspected ${event.targetId}`;
      break;
    case "player.waited":
      tags.push(event.actorId);
      tags.push(event.locationId);
      detail = `${event.actorId} waited at ${event.locationId}`;
      break;
    case "item.changed":
      tags.push(event.actorId);
      tags.push(event.itemId, event.action);
      if (event.targetId) tags.push(event.targetId);
      detail = `${event.actorId} ${event.action} ${event.itemId}${event.targetId ? ` on ${event.targetId}` : ""}`;
      importance = 70;
      break;
    case "phone.used":
      tags.push(event.actorId);
      tags.push(event.action, event.target);
      detail =
        event.action === "message"
          ? `${event.actorId} messaged ${event.target}: ${event.text}`
          : `${event.actorId} used phone to ${event.action} ${event.target}`;
      break;
    case "item.device_used":
      tags.push(event.actorId, event.itemId, event.action, event.target);
      detail =
        event.action === "message"
          ? `${event.actorId} messaged ${event.target} via ${event.itemId}: ${event.text}`
          : `${event.actorId} used ${event.itemId} to ${event.action} ${event.target}`;
      break;
    case "character.waited":
      tags.push(event.actorId, event.locationId);
      detail = `${event.actorId} waited at ${event.locationId}`;
      break;
    case "character.moved":
      tags.push(event.actorId, event.from, event.to);
      detail = `${event.actorId} moved from ${event.from} to ${event.to}`;
      break;
    case "director.relocated":
    case "schedule.relocated":
      tags.push(event.actorId, event.from, event.to);
      detail = `${event.actorId} moved from ${event.from} to ${event.to}`;
      break;
    case "character.spoke":
      tags.push(event.actorId, event.channel);
      detail = `${event.actorId} said: ${event.text}`;
      break;
    case "story.event":
      tags.push(event.eventId, event.source, event.locationId, ...event.actorIds);
      detail = `${event.summary}: ${event.narrative.join(" ")}`;
      importance =
        event.source === "beat" || event.actorIds.length > 0 ? 90 : 35;
      break;
  }
  return { summary: `${event.type}: ${detail}`, tags: [...new Set(tags)], importance };
}

function eventKind(event: WorldEvent, characterId: string): MemoryKind {
  if (
    event.type === "character.spoke" &&
    event.channel === "local" &&
    event.actorId !== characterId
  ) {
    return "hearsay";
  }
  if ("actorIds" in event) return event.actorIds.includes(characterId) ? "experienced" : "witnessed";
  if (event.type === "player.spoke" && event.characterId === characterId) {
    return "experienced";
  }
  if (
    (event.type === "phone.used" || event.type === "item.device_used") &&
    event.action !== "search" &&
    event.target === characterId
  ) {
    return "experienced";
  }
  return event.actorId === characterId ? "experienced" : "witnessed";
}

function memoryCredibility(kind: MemoryKind): number {
  if (kind === "canon" || kind === "experienced") return 100;
  if (kind === "witnessed") return 90;
  return 60;
}

export interface PerceptionWitness {
  characterId: string;
  locationId: string;
}

export function stagePerceptions(
  turn: number,
  event: WorldEvent,
  witnesses: PerceptionWitness[],
): MemoryRecord[] {
  requireTurn(turn);
  requireText(event.id, "EVENT_ID_REQUIRED");
  const details = eventDetails(event);
  const byCharacter = new Map<string, PerceptionWitness>();
  for (const witness of witnesses) {
    requireText(witness.characterId, "INVALID_WITNESS");
    requireText(witness.locationId, "LOCATION_ID_REQUIRED");
    byCharacter.set(witness.characterId, witness);
  }
  return [...byCharacter.values()].map(({ characterId, locationId }) => {
    const kind = eventKind(event, characterId);
    return {
      ...(kind === "hearsay" && event.type === "character.spoke"
        ? { sourceCharacterId: event.actorId }
        : {}),
      id: `${event.id}:memory:${characterId}`,
      characterId,
      eventId: event.id,
      kind,
      turn,
      locationId,
      summary: details.summary,
      importance: details.importance,
      credibility: memoryCredibility(kind),
      tags: details.tags,
    };
  });
}

export function recordPerceptions(
  db: Database,
  runId: string,
  turn: number,
  event: WorldEvent,
  witnesses: string[],
): void {
  requireText(runId, "RUN_ID_REQUIRED");
  requireTurn(turn);
  requireText(event.id, "EVENT_ID_REQUIRED");
  const owners = uniqueTexts(witnesses, "INVALID_WITNESS");
  const details = eventDetails(event);

  db.transaction(() => {
    const run = db
      .query<{ current_location_id: string }, [string]>(
        "SELECT current_location_id FROM runs WHERE id = ?",
      )
      .get(runId);
    if (!run) throw new Error("RUN_NOT_FOUND");
    const findCharacter = db.query(
      "SELECT 1 FROM characters WHERE run_id = ? AND character_id = ?",
    );
    for (const characterId of owners) {
      if (!findCharacter.get(runId, characterId)) throw new Error("CHARACTER_NOT_FOUND");
    }

    const locationId =
      event.type === "player.moved"
        ? event.to
        : event.type === "player.waited"
          ? event.locationId
          : run.current_location_id;
    const memories = stagePerceptions(
      turn,
      event,
      owners.map((characterId) => ({ characterId, locationId })),
    );
    const insertMemory = db.query(
      "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertTag = db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)");
    for (const memory of memories) {
      insertMemory.run(
        memory.id,
        runId,
        memory.characterId,
        event.id,
        memory.kind,
        memory.sourceCharacterId ?? null,
        turn,
        locationId,
        details.summary,
        details.importance,
        memory.credibility,
      );
      for (const tag of details.tags) insertTag.run(memory.id, tag);
      indexMemoryForSearch(db, {
        memoryId: memory.id,
        runId,
        characterId: memory.characterId,
        summary: details.summary,
        tags: details.tags,
      });
    }
  }).immediate();
}

export function recordHearsay(
  db: Database,
  runId: string,
  turn: number,
  speakerId: string,
  listenerId: string,
  sourceMemoryId: string,
  summary: string,
  tags: string[],
  credibility: number,
): void {
  requireText(runId, "RUN_ID_REQUIRED");
  requireTurn(turn);
  requireText(speakerId, "SPEAKER_ID_REQUIRED");
  requireText(listenerId, "LISTENER_ID_REQUIRED");
  requireText(sourceMemoryId, "SOURCE_MEMORY_ID_REQUIRED");
  requireText(summary, "MEMORY_SUMMARY_REQUIRED");
  requireCredibility(credibility);
  const safeTags = uniqueTexts(tags, "INVALID_MEMORY_TAG");

  db.transaction(() => {
    const run = db
      .query<{ current_location_id: string }, [string]>(
        "SELECT current_location_id FROM runs WHERE id = ?",
      )
      .get(runId);
    if (!run) throw new Error("RUN_NOT_FOUND");
    const findCharacter = db.query(
      "SELECT 1 FROM characters WHERE run_id = ? AND character_id = ?",
    );
    if (!findCharacter.get(runId, speakerId) || !findCharacter.get(runId, listenerId)) {
      throw new Error("CHARACTER_NOT_FOUND");
    }
    if (
      !db
        .query(
          "SELECT 1 FROM memories WHERE run_id = ? AND character_id = ? AND id = ?",
        )
        .get(runId, speakerId, sourceMemoryId)
    ) {
      throw new Error("SOURCE_MEMORY_NOT_FOUND");
    }

    const memoryId = crypto.randomUUID();
    db.query(
      "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility) VALUES (?, ?, ?, ?, 'hearsay', ?, ?, ?, ?, 60, ?)",
    ).run(
      memoryId,
      runId,
      listenerId,
      `hearsay:${sourceMemoryId}`,
      speakerId,
      turn,
      run.current_location_id,
      summary,
      credibility,
    );
    const insertTag = db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)");
    for (const tag of safeTags) insertTag.run(memoryId, tag);
    indexMemoryForSearch(db, {
      memoryId,
      runId,
      characterId: listenerId,
      summary,
      tags: safeTags,
    });
  }).immediate();
}

export function retrieveMemories(db: Database, query: MemoryQuery): MemoryRecord[] {
  requireText(query.runId, "RUN_ID_REQUIRED");
  requireText(query.characterId, "CHARACTER_ID_REQUIRED");
  requireText(query.locationId, "LOCATION_ID_REQUIRED");
  const tags = uniqueTexts(query.tags, "INVALID_MEMORY_TAG");
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw new Error("INVALID_MEMORY_LIMIT");
  }

  const rows: MemoryRow[] = [];
  const seen = new Set<string>();
  const addRows = (candidates: MemoryRow[], maxAdd: number): void => {
    let added = 0;
    for (const row of candidates) {
      if (rows.length >= query.limit || added >= maxAdd) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
      added += 1;
    }
  };

  // L0: Pinned / canon memories (never evicted by turn chatter)
  const pinnedBudget = Math.min(6, query.limit);
  if (pinnedBudget > 0) {
    addRows(
      db
        .query<MemoryRow, [string, string, number]>(`
          SELECT m.*
          FROM memories m
          WHERE m.run_id = ? AND m.character_id = ?
            AND (m.pinned = 1 OR m.kind = 'canon')
          ORDER BY m.importance DESC, m.turn DESC, m.id ASC
          LIMIT ?
        `)
        .all(query.runId, query.characterId, pinnedBudget),
      pinnedBudget,
    );
  }

  // L2a: FTS5 natural-language episodic recall (includes archived memories so long-ago clues remain recallable)
  // Split compound multi-topic questions by clause punctuation and interleave top matches per clause so one chatty topic cannot drown out another.
  const ftsBudget = query.queryText ? Math.min(6, Math.max(0, query.limit - rows.length)) : 0;
  if (query.queryText && ftsBudget > 0) {
    const rawClauses = query.queryText
      .split(/[。！？；!?;，,\n]+/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2);
    const clauseQueries: string[] = [];
    const seenQueries = new Set<string>();
    const pushQuery = (text: string): void => {
      const q = buildFtsMatchQuery(text);
      if (q && !seenQueries.has(q)) {
        seenQueries.add(q);
        clauseQueries.push(q);
      }
    };
    if (rawClauses.length >= 2) {
      for (const clause of rawClauses.slice(-4)) pushQuery(clause);
    }
    pushQuery(query.queryText);

    const ftsStmt = db.query<MemoryRow, [string, string, string, number]>(`
      SELECT m.*
      FROM memories_fts f
      JOIN memories m ON m.id = f.memory_id
      WHERE f.run_id = ? AND f.character_id = ? AND m.run_id = f.run_id AND m.character_id = f.character_id
        AND m.kind NOT IN ('inference', 'reflection')
        AND memories_fts MATCH ?
      ORDER BY bm25(memories_fts), m.importance DESC, m.turn DESC, m.id ASC
      LIMIT ?
    `);
    const perClauseResults: MemoryRow[][] = [];
    for (const matchQuery of clauseQueries) {
      try {
        perClauseResults.push(
          ftsStmt.all(query.runId, query.characterId, matchQuery, ftsBudget + seen.size),
        );
      } catch {
        // Ignore malformed FTS syntax; structured retrieval still runs deterministically.
      }
    }
    // Interleave hits round-robin across clauses using per-clause cursors (skipping already-seen IDs and duplicate summaries)
    const seenSummaries = new Set(rows.map((r) => r.summary));
    const cursors = perClauseResults.map(() => 0);
    let remainingFts = ftsBudget;
    while (remainingFts > 0) {
      let progressed = false;
      for (let i = 0; i < perClauseResults.length && remainingFts > 0; i += 1) {
        const bucket = perClauseResults[i]!;
        while (cursors[i]! < bucket.length) {
          const candidate = bucket[cursors[i]!]!;
          cursors[i] = cursors[i]! + 1;
          if (seen.has(candidate.id) || seenSummaries.has(candidate.summary)) {
            continue;
          }
          seenSummaries.add(candidate.summary);
          addRows([candidate], 1);
          remainingFts -= 1;
          progressed = true;
          break;
        }
      }
      if (!progressed) break;
    }
  }

  // L1: Recent working memory (protected quota so high-importance events never crowd out recent dialogue)
  const workingBudget =
    query.limit >= 6
      ? Math.min(Math.max(2, Math.floor(query.limit / 3)), Math.max(0, query.limit - rows.length))
      : 0;
  if (workingBudget > 0) {
    const recentWorking = db
      .query<MemoryRow, [string, string, number]>(`
        SELECT m.*
        FROM memories m
        WHERE m.run_id = ? AND m.character_id = ?
          AND m.archived = 0
          AND m.kind NOT IN ('inference', 'reflection')
        ORDER BY m.turn DESC, m.importance DESC, m.id ASC
        LIMIT ?
      `)
      .all(query.runId, query.characterId, workingBudget + seen.size);
    addRows(recentWorking, workingBudget);
  }

  // L2r: Long-horizon reflection summaries (bounded to 2 so compressed history remains visible)
  const reflectionBudget = Math.min(2, Math.max(0, query.limit - rows.length));
  if (reflectionBudget > 0) {
    const reflections = db
      .query<MemoryRow, [string, string, number]>(`
        SELECT m.*
        FROM memories m
        WHERE m.run_id = ? AND m.character_id = ?
          AND m.archived = 0
          AND m.kind = 'reflection'
        ORDER BY m.turn DESC, m.importance DESC, m.id ASC
        LIMIT ?
      `)
      .all(query.runId, query.characterId, reflectionBudget + seen.size);
    addRows(reflections, reflectionBudget);
  }

  // L2b: Structured relevance (importance >= 80, current location, or matching tags; non-inference, non-archived)
  const remainingBeforeInference = Math.max(0, query.limit - rows.length);
  if (remainingBeforeInference > 0) {
    const tagBranch = tags.length > 0 ? `t.tag IN (${tags.map(() => "?").join(",")})` : "0";
    const relevant = db
      .query<MemoryRow, (string | number)[]>(`
        SELECT DISTINCT m.*
        FROM memories m
        LEFT JOIN memory_tags t ON t.memory_id = m.id
        WHERE m.run_id = ? AND m.character_id = ?
          AND m.archived = 0
          AND m.kind != 'inference'
          AND (m.importance >= 80 OR m.location_id = ? OR ${tagBranch})
        ORDER BY m.importance DESC, m.turn DESC, m.id ASC
        LIMIT ?
      `)
      .all(
        query.runId,
        query.characterId,
        query.locationId,
        ...tags,
        remainingBeforeInference + seen.size,
      );
    addRows(relevant, remainingBeforeInference);
  }

  // L3: Bounded inferences (capped at 2 so subjective guesses never drown out facts)
  const inferenceBudget = Math.min(2, Math.max(0, query.limit - rows.length));
  if (inferenceBudget > 0) {
    const inferences = db
      .query<MemoryRow, [string, string, number]>(`
        SELECT m.*
        FROM memories m
        WHERE m.run_id = ? AND m.character_id = ?
          AND m.archived = 0
          AND m.kind = 'inference'
        ORDER BY m.turn DESC, m.importance DESC, m.id ASC
        LIMIT ?
      `)
      .all(query.runId, query.characterId, inferenceBudget + seen.size);
    addRows(inferences, inferenceBudget);
  }

  // Backfill remaining slots with recent unarchived non-inference memories
  if (rows.length < query.limit) {
    const excluded = rows.map(({ id }) => id);
    const exclusion =
      excluded.length > 0 ? `AND m.id NOT IN (${excluded.map(() => "?").join(",")})` : "";
    addRows(
      db
        .query<MemoryRow, (string | number)[]>(`
          SELECT m.*
          FROM memories m
          WHERE m.run_id = ? AND m.character_id = ?
            AND m.archived = 0
            AND m.kind != 'inference'
            ${exclusion}
          ORDER BY m.turn DESC, m.importance DESC, m.id ASC
          LIMIT ?
        `)
        .all(
          query.runId,
          query.characterId,
          ...excluded,
          query.limit - rows.length,
        ),
      query.limit - rows.length,
    );
  }

  const tagsByMemory = new Map<string, string[]>();
  if (rows.length > 0) {
    const ids = rows.map(({ id }) => id);
    const tagRows = db
      .query<{ memory_id: string; tag: string }, string[]>(`
        SELECT mt.memory_id, mt.tag
        FROM memory_tags mt
        JOIN memories m ON m.id = mt.memory_id
        WHERE m.run_id = ? AND m.character_id = ?
          AND mt.memory_id IN (${ids.map(() => "?").join(",")})
        ORDER BY mt.memory_id, mt.tag
      `)
      .all(query.runId, query.characterId, ...ids);
    for (const row of tagRows) {
      const memoryTags = tagsByMemory.get(row.memory_id) ?? [];
      memoryTags.push(row.tag);
      tagsByMemory.set(row.memory_id, memoryTags);
    }
  }

  return rows.map((row) => ({
    id: row.id,
    characterId: row.character_id,
    eventId: row.event_id,
    kind: row.kind,
    ...(row.source_character_id === null ? {} : { sourceCharacterId: row.source_character_id }),
    turn: row.turn,
    locationId: row.location_id,
    summary: row.summary,
    importance: row.importance,
    credibility: row.credibility,
    tags: tagsByMemory.get(row.id) ?? [],
    ...(row.pinned === 1 ? { pinned: true } : {}),
    ...(row.archived === 1 ? { archived: true } : {}),
  }));
}
