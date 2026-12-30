import type { Database } from "bun:sqlite";

import type {
  CharacterDirection,
  EntityLedgerEntry,
  MemoryRecord,
  RunSnapshot,
  TurnResult,
  WorldLogEntry,
} from "../contracts";
import { retrieveMemories } from "../core/perception";
import type { StoryRepository } from "../story/repository";
import { indexMemoryForSearch } from "./database";
import {
  commitTurn,
  getOrCreateRun,
  loadCommittedRequest,
  loadCommittedTurns,
  loadCommunicationTurns,
  loadRecentNarratives,
  loadPlayerRelationships,
  loadRun,
  loadRunEngineState,
  loadRunRandomState,
  restartRun,
  type RestartRequest,
  type RunEngineState,
  type RunRandomState,
  type TurnCommitProjection,
} from "./runs";
import type {
  AppendWorldLogInput,
  CompactionOptions,
  CompactionResult,
  GameStore,
  MemoryRetrievalOptions,
} from "./store";

export class SqliteGameStore implements GameStore {
  constructor(public readonly db: Database) {}

  getCurrentRunMeta(installationId: string) {
    const row = this.db
      .query<
        {
          id: string;
          turn: number;
          story_id: string;
          story_version: string;
        },
        [string]
      >(
        "SELECT id, turn, story_id, story_version FROM runs WHERE installation_id = ?",
      )
      .get(installationId);
    return row
      ? {
          id: row.id,
          turn: row.turn,
          storyId: row.story_id,
          storyVersion: row.story_version,
        }
      : undefined;
  }

  getRunMetaById(runId: string) {
    const row = this.db
      .query<
        {
          id: string;
          turn: number;
          story_id: string;
          story_version: string;
        },
        [string]
      >("SELECT id, turn, story_id, story_version FROM runs WHERE id = ?")
      .get(runId);
    return row
      ? {
          id: row.id,
          turn: row.turn,
          storyId: row.story_id,
          storyVersion: row.story_version,
        }
      : undefined;
  }

  getOrCreateRun(
    installationId: string,
    story: StoryRepository,
    randomSeed?: number,
  ): Promise<RunSnapshot> {
    return getOrCreateRun(this.db, installationId, story, randomSeed);
  }

  restartRun(
    installationId: string,
    story: StoryRepository,
    request: RestartRequest,
    randomSeed?: number,
  ): Promise<RunSnapshot> {
    return restartRun(this.db, installationId, story, request, randomSeed);
  }

  loadRun(runId: string): RunSnapshot {
    return loadRun(this.db, runId);
  }

  loadPlayerRelationships(runId: string) {
    return loadPlayerRelationships(this.db, runId);
  }

  loadRunEngineState(runId: string): RunEngineState {
    return loadRunEngineState(this.db, runId);
  }

  loadRunRandomState(runId: string): RunRandomState {
    return loadRunRandomState(this.db, runId);
  }

  loadDiscoveries(
    runId: string,
    kind: "location" | "beat" | "event" | "page",
  ): Set<string> {
    return new Set(
      this.db
        .query<{ discovery_id: string }, [string, string]>(
          "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = ?",
        )
        .all(runId, kind)
        .map(({ discovery_id }) => discovery_id),
    );
  }

  loadCommittedRequest(runId: string, requestId: string): TurnResult | undefined {
    return loadCommittedRequest(this.db, runId, requestId);
  }

  loadLatestTurnResult(runId: string, expectedTurn: number): TurnResult | undefined {
    if (expectedTurn === 0) return undefined;
    const row = this.db
      .query<{ request_id: string }, [string]>(
        "SELECT request_id FROM turn_requests WHERE run_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(runId);
    if (!row) throw new Error("TURN_RESULT_NOT_FOUND");
    const result = loadCommittedRequest(this.db, runId, row.request_id);
    if (!result || result.turn !== expectedTurn) {
      throw new Error("INVALID_TURN_RESULT");
    }
    return result;
  }

  loadCommittedTurns(runId: string): TurnResult[] {
    return loadCommittedTurns(this.db, runId);
  }

  loadCommunicationTurns(runId: string): TurnResult[] {
    return loadCommunicationTurns(this.db, runId);
  }

  loadRecentNarratives(runId: string) {
    return loadRecentNarratives(this.db, runId);
  }

  commitTurn(
    runId: string,
    requestId: string,
    expectedTurn: number,
    result: TurnResult,
    projection?: TurnCommitProjection,
    story?: StoryRepository,
  ): TurnResult {
    return commitTurn(
      this.db,
      runId,
      requestId,
      expectedTurn,
      result,
      projection,
      story,
    );
  }

  insertMemories(runId: string, memories: MemoryRecord[]): void {
    this.db
      .transaction(() => {
        const insertMemory = this.db.query(
          "INSERT INTO memories (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility, pinned, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const insertTag = this.db.query(
          "INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)",
        );
        for (const memory of memories) {
          insertMemory.run(
            memory.id,
            runId,
            memory.characterId,
            memory.eventId,
            memory.kind,
            memory.sourceCharacterId ?? null,
            memory.turn,
            memory.locationId,
            memory.summary,
            memory.importance,
            memory.credibility,
            memory.pinned ? 1 : 0,
            memory.archived ? 1 : 0,
          );
          const uniqueTags = [...new Set(memory.tags)];
          for (const tag of uniqueTags) insertTag.run(memory.id, tag);
          indexMemoryForSearch(this.db, {
            memoryId: memory.id,
            runId,
            characterId: memory.characterId,
            summary: memory.summary,
            tags: uniqueTags,
          });
        }
      })
      .immediate();
  }

  retrieveMemories(query: MemoryRetrievalOptions): MemoryRecord[] {
    return retrieveMemories(this.db, query);
  }

  compactCharacterMemories(
    runId: string,
    characterId: string,
    currentTurn: number,
    options: CompactionOptions = {},
  ): CompactionResult {
    const threshold = options.threshold ?? 24;
    const keepRecent = options.keepRecent ?? 8;
    return this.db
      .transaction((): CompactionResult => {
        const candidates = this.db
          .query<
            {
              id: string;
              turn: number;
              location_id: string;
              summary: string;
              importance: number;
            },
            [string, string]
          >(
            `SELECT id, turn, location_id, summary, importance
             FROM memories INDEXED BY idx_memory_active
             WHERE run_id = ? AND character_id = ?
               AND pinned = 0 AND archived = 0
               AND kind NOT IN ('canon', 'reflection')
               AND event_id NOT LIKE 'epoch:%'
             ORDER BY turn ASC, id ASC`,
          )
          .all(runId, characterId);
        if (candidates.length <= threshold) {
          return { archivedCount: 0 };
        }
        const toArchive = candidates.slice(
          0,
          Math.max(0, candidates.length - keepRecent),
        );
        if (toArchive.length === 0) return { archivedCount: 0 };

        const firstTurn = toArchive[0]!.turn;
        const lastTurn = toArchive[toArchive.length - 1]!.turn;
        const highValue = [...toArchive]
          .sort((a, b) => b.importance - a.importance || b.turn - a.turn)
          .slice(0, 4);
        const recentTail = toArchive.slice(-3);
        const chosenById = new Map<string, (typeof toArchive)[number]>();
        for (const item of [...highValue, ...recentTail]) {
          chosenById.set(item.id, item);
        }
        const selected = [...chosenById.values()]
          .sort((a, b) => a.turn - b.turn)
          .slice(-6);
        const locations = [...new Set(toArchive.map(({ location_id }) => location_id))];
        const snippets = selected
          .map(({ turn, summary }) => `[T${turn}] ${summary.slice(0, 90)}`)
          .join("；");
        const summaryText = `阶段反思（回合 ${firstTurn}-${lastTurn}，地点 ${locations.join("/")}，归档 ${toArchive.length} 条记忆）：${snippets}`;
        const summaryId = `reflection:${runId}:${characterId}:${firstTurn}-${lastTurn}:${currentTurn}`;
        const locationId = toArchive[toArchive.length - 1]!.location_id;

        const markArchived = this.db.query(
          "UPDATE memories SET archived = 1 WHERE id = ? AND run_id = ? AND character_id = ?",
        );
        for (const row of toArchive) {
          markArchived.run(row.id, runId, characterId);
        }

        this.db
          .query(
            `INSERT OR REPLACE INTO memories
              (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility, pinned, archived)
             VALUES (?, ?, ?, ?, 'reflection', NULL, ?, ?, ?, 78, 90, 0, 0)`,
          )
          .run(
            summaryId,
            runId,
            characterId,
            `epoch:${firstTurn}-${lastTurn}`,
            currentTurn,
            locationId,
            summaryText,
          );
        const insertTag = this.db.query(
          "INSERT OR IGNORE INTO memory_tags (memory_id, tag) VALUES (?, ?)",
        );
        insertTag.run(summaryId, "reflection");
        insertTag.run(summaryId, "epoch_summary");
        indexMemoryForSearch(this.db, {
          memoryId: summaryId,
          runId,
          characterId,
          summary: summaryText,
          tags: ["reflection", "epoch_summary", ...locations],
        });

        // Secondary compaction: keep active reflection summaries bounded to at most 4 over 200+ turns
        const activeReflections = this.db
          .query<{ id: string; turn: number; location_id: string; summary: string }, [string, string]>(
            `SELECT id, turn, location_id, summary
             FROM memories INDEXED BY idx_memory_active
             WHERE run_id = ? AND character_id = ?
               AND kind = 'reflection' AND archived = 0
             ORDER BY turn ASC, id ASC`,
          )
          .all(runId, characterId);
        if (activeReflections.length > 4) {
          const olderReflections = activeReflections.slice(0, activeReflections.length - 3);
          for (const older of olderReflections) {
            markArchived.run(older.id, runId, characterId);
          }
          const digestId = `reflection:digest:${runId}:${characterId}:${currentTurn}`;
          const digestText = `长程记忆提炼（合并 ${olderReflections.length} 段反思，截至回合 ${currentTurn}）：${olderReflections
            .map(({ summary }) => summary.slice(0, 120))
            .join(" | ")}`.slice(0, 600);
          this.db
            .query(
              `INSERT OR REPLACE INTO memories
                (id, run_id, character_id, event_id, kind, source_character_id, turn, location_id, summary, importance, credibility, pinned, archived)
               VALUES (?, ?, ?, ?, 'reflection', NULL, ?, ?, ?, 80, 90, 0, 0)`,
            )
            .run(
              digestId,
              runId,
              characterId,
              `epoch:digest:${currentTurn}`,
              currentTurn,
              locationId,
              digestText,
            );
          insertTag.run(digestId, "reflection");
          insertTag.run(digestId, "epoch_digest");
          indexMemoryForSearch(this.db, {
            memoryId: digestId,
            runId,
            characterId,
            summary: digestText,
            tags: ["reflection", "epoch_digest"],
          });
        }

        return { archivedCount: toArchive.length, summaryId };
      })
      .immediate();
  }

  appendWorldLog(input: AppendWorldLogInput): WorldLogEntry {
    const detailsJson = JSON.stringify(input.details ?? {});
    const info = this.db
      .query(
        "INSERT INTO world_log (run_id, turn, action_type, location_id, summary, details_json) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.runId,
        input.turn,
        input.actionType,
        input.locationId,
        input.summary,
        detailsJson,
      );
    return {
      seq: Number(info.lastInsertRowid),
      runId: input.runId,
      turn: input.turn,
      actionType: input.actionType,
      locationId: input.locationId,
      summary: input.summary,
      ...(input.details ? { details: input.details } : {}),
    };
  }

  listWorldLogSince(
    runId: string,
    afterSeq: number,
    limit = 50,
    order: "asc" | "desc" = "asc",
  ): WorldLogEntry[] {
    return this.db
      .query<
        {
          seq: number;
          run_id: string;
          turn: number;
          action_type: string;
          location_id: string;
          summary: string;
          details_json: string;
        },
        [string, number, number]
      >(
        `SELECT seq, run_id, turn, action_type, location_id, summary, details_json
         FROM world_log
         WHERE run_id = ? AND seq > ?
         ORDER BY seq ${order === "desc" ? "DESC" : "ASC"}
         LIMIT ?`,
      )
      .all(runId, afterSeq, limit)
      .map((row) => {
        const parsed = JSON.parse(row.details_json) as Record<string, unknown>;
        return {
          seq: row.seq,
          runId: row.run_id,
          turn: row.turn,
          actionType: row.action_type,
          locationId: row.location_id,
          summary: row.summary,
          ...(Object.keys(parsed).length > 0 ? { details: parsed } : {}),
        };
      });
  }

  latestWorldLogSeq(runId: string): number {
    const row = this.db
      .query<{ max_seq: number | null }, [string]>(
        "SELECT MAX(seq) AS max_seq FROM world_log WHERE run_id = ?",
      )
      .get(runId);
    return row?.max_seq ?? 0;
  }

  setCharacterDirection(runId: string, direction: CharacterDirection): void {
    this.db
      .query(
        `INSERT INTO character_directions
          (run_id, character_id, objective, guidance, issued_turn, expires_at_turn)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, character_id) DO UPDATE SET
           objective = excluded.objective,
           guidance = excluded.guidance,
           issued_turn = excluded.issued_turn,
           expires_at_turn = excluded.expires_at_turn`,
      )
      .run(
        runId,
        direction.characterId,
        direction.objective,
        direction.guidance,
        direction.issuedTurn,
        direction.expiresAtTurn,
      );
  }

  getActiveCharacterDirection(
    runId: string,
    characterId: string,
    currentTurn: number,
  ): CharacterDirection | undefined {
    const row = this.db
      .query<
        {
          character_id: string;
          objective: string;
          guidance: string;
          issued_turn: number;
          expires_at_turn: number;
        },
        [string, string, number]
      >(
        `SELECT character_id, objective, guidance, issued_turn, expires_at_turn
         FROM character_directions
         WHERE run_id = ? AND character_id = ? AND expires_at_turn >= ?`,
      )
      .get(runId, characterId, currentTurn);
    return row
      ? {
          characterId: row.character_id,
          objective: row.objective,
          guidance: row.guidance,
          issuedTurn: row.issued_turn,
          expiresAtTurn: row.expires_at_turn,
        }
      : undefined;
  }

  listActiveCharacterDirections(
    runId: string,
    currentTurn: number,
  ): CharacterDirection[] {
    return this.db
      .query<
        {
          character_id: string;
          objective: string;
          guidance: string;
          issued_turn: number;
          expires_at_turn: number;
        },
        [string, number]
      >(
        `SELECT character_id, objective, guidance, issued_turn, expires_at_turn
         FROM character_directions
         WHERE run_id = ? AND expires_at_turn >= ?
         ORDER BY character_id ASC`,
      )
      .all(runId, currentTurn)
      .map((row) => ({
        characterId: row.character_id,
        objective: row.objective,
        guidance: row.guidance,
        issuedTurn: row.issued_turn,
        expiresAtTurn: row.expires_at_turn,
      }));
  }

  upsertEntityLedger(runId: string, entry: EntityLedgerEntry): void {
    const trust = Math.max(-10, Math.min(10, Math.trunc(entry.trust ?? 0)));
    const suspicion = Math.max(0, Math.min(10, Math.trunc(entry.suspicion ?? 0)));
    this.db
      .query(
        `INSERT INTO entity_ledger
          (run_id, character_id, entity_id, stance, trust, suspicion, known_facts_json, updated_turn)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, character_id, entity_id) DO UPDATE SET
           stance = excluded.stance,
           trust = excluded.trust,
           suspicion = excluded.suspicion,
           known_facts_json = excluded.known_facts_json,
           updated_turn = excluded.updated_turn`,
      )
      .run(
        runId,
        entry.characterId,
        entry.entityId,
        entry.stance,
        trust,
        suspicion,
        JSON.stringify([...new Set(entry.knownFacts)].slice(-8)),
        entry.updatedTurn,
      );
  }

  listEntityLedger(runId: string, characterId: string): EntityLedgerEntry[] {
    return this.db
      .query<
        {
          character_id: string;
          entity_id: string;
          stance: string;
          trust: number;
          suspicion: number;
          known_facts_json: string;
          updated_turn: number;
        },
        [string, string]
      >(
        `SELECT character_id, entity_id, stance, trust, suspicion, known_facts_json, updated_turn
         FROM entity_ledger
         WHERE run_id = ? AND character_id = ?
         ORDER BY updated_turn DESC, entity_id ASC`,
      )
      .all(runId, characterId)
      .map((row) => ({
        characterId: row.character_id,
        entityId: row.entity_id,
        stance: row.stance,
        trust: row.trust,
        suspicion: row.suspicion,
        knownFacts: JSON.parse(row.known_facts_json) as string[],
        updatedTurn: row.updated_turn,
      }));
  }
}

export function createSqliteStore(db: Database): SqliteGameStore {
  return new SqliteGameStore(db);
}
