import { Database } from "bun:sqlite";

import { tokenizeForSearch } from "./tokenize";

// Turn results are serialized by JSON.stringify. Use the event type strings
// as an index prefilter, then check parsed events, contacts and channels.
export const communicationTurnFilter = `json_valid(result_json) AND (
  instr(result_json, '"phone.used"') > 0 OR instr(result_json, '"item.device_used"') > 0
)`;

const schema = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL UNIQUE,
  story_id TEXT NOT NULL,
  story_version TEXT NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0 CHECK (turn >= 0),
  current_location_id TEXT NOT NULL,
  phase_id TEXT NOT NULL,
  ending_id TEXT,
  flags_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(flags_json))
);
CREATE TABLE IF NOT EXISTS run_engine_state (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  stagnation_count INTEGER NOT NULL DEFAULT 0 CHECK (stagnation_count >= 0),
  recovery_counts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(recovery_counts_json)),
  last_director_log_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_director_log_seq >= 0),
  actions_since_director INTEGER NOT NULL DEFAULT 0 CHECK (actions_since_director >= 0),
  director_notes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS run_random_state (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  seed INTEGER NOT NULL CHECK (seed >= 0 AND seed <= 4294967295),
  cursor INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0 AND cursor <= 4294967295)
);
CREATE TABLE IF NOT EXISTS characters (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  initialized INTEGER NOT NULL DEFAULT 0 CHECK (initialized IN (0, 1)),
  state_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(state_json)),
  PRIMARY KEY (run_id, character_id)
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_character_id TEXT,
  turn INTEGER NOT NULL CHECK (turn >= 0),
  location_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  importance INTEGER NOT NULL,
  credibility INTEGER NOT NULL CHECK (credibility >= 0 AND credibility <= 100),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);
CREATE TABLE IF NOT EXISTS memory_tags (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag)
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  run_id UNINDEXED,
  character_id UNINDEXED,
  tokens
);
CREATE TABLE IF NOT EXISTS world_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  turn INTEGER NOT NULL CHECK (turn >= 0),
  action_type TEXT NOT NULL,
  location_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json))
);
CREATE TABLE IF NOT EXISTS character_directions (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  guidance TEXT NOT NULL,
  issued_turn INTEGER NOT NULL CHECK (issued_turn >= 0),
  expires_at_turn INTEGER NOT NULL CHECK (expires_at_turn >= issued_turn),
  PRIMARY KEY (run_id, character_id)
);
CREATE TABLE IF NOT EXISTS entity_ledger (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  stance TEXT NOT NULL DEFAULT 'neutral',
  trust INTEGER NOT NULL DEFAULT 0 CHECK (trust >= -10 AND trust <= 10),
  suspicion INTEGER NOT NULL DEFAULT 0 CHECK (suspicion >= 0 AND suspicion <= 10),
  known_facts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(known_facts_json)),
  updated_turn INTEGER NOT NULL CHECK (updated_turn >= 0),
  PRIMARY KEY (run_id, character_id, entity_id)
);
CREATE TABLE IF NOT EXISTS items (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  holder_type TEXT NOT NULL,
  holder_id TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(state_json)),
  PRIMARY KEY (run_id, item_id)
);
CREATE TABLE IF NOT EXISTS turn_requests (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  PRIMARY KEY (run_id, request_id)
);
CREATE TABLE IF NOT EXISTS discoveries (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  discovery_id TEXT NOT NULL,
  PRIMARY KEY (run_id, kind, discovery_id)
);
CREATE INDEX IF NOT EXISTS idx_memories_owner_turn
  ON memories (run_id, character_id, turn DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_memories_owner_importance
  ON memories (run_id, character_id, importance DESC, turn DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_memory_tags_tag
  ON memory_tags (tag, memory_id);
CREATE INDEX IF NOT EXISTS idx_world_log_run_seq
  ON world_log (run_id, seq);
CREATE INDEX IF NOT EXISTS idx_turn_requests_run ON turn_requests (run_id);
CREATE INDEX IF NOT EXISTS idx_turn_narratives
  ON turn_requests (run_id, json_extract(result_json, '$.turn') DESC)
  WHERE json_valid(result_json) AND json_array_length(result_json, '$.narrative') > 0;
CREATE INDEX IF NOT EXISTS idx_turn_communications
  ON turn_requests (run_id, json_extract(result_json, '$.turn'))
  WHERE ${communicationTurnFilter};
CREATE INDEX IF NOT EXISTS idx_character_directions_run
  ON character_directions (run_id, expires_at_turn);
CREATE INDEX IF NOT EXISTS idx_entity_ledger_owner
  ON entity_ledger (run_id, character_id);
`;

function columnNames(db: Database, table: string): Set<string> {
  return new Set(
    db
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name }) => name),
  );
}

export function indexMemoryForSearch(
  db: Database,
  input: {
    memoryId: string;
    runId: string;
    characterId: string;
    summary: string;
    tags: string[];
  },
): void {
  const tokens = tokenizeForSearch(`${input.summary} ${input.tags.join(" ")}`);
  if (tokens.length === 0) {
    db.query("DELETE FROM memory_search_keys WHERE memory_id = ?").run(input.memoryId);
    return;
  }
  db.query("INSERT OR IGNORE INTO memory_search_keys (memory_id) VALUES (?)")
    .run(input.memoryId);
  db.query(
    `INSERT OR REPLACE INTO memories_fts (rowid, memory_id, run_id, character_id, tokens)
     SELECT fts_id, memory_id, ?, ?, ? FROM memory_search_keys WHERE memory_id = ?`,
  ).run(input.runId, input.characterId, tokens, input.memoryId);
}

// FTS5 cannot index its metadata columns. Preserve existing FTS rowids and
// localized tokens when upgrading saves, then address each document by rowid.
function prepareMemoryIndexes(db: Database): void {
  db.transaction(() => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memory_active
        ON memories (run_id, character_id, turn DESC, importance DESC, id)
        WHERE archived = 0;
      CREATE INDEX IF NOT EXISTS idx_memory_pinned
        ON memories (run_id, character_id, importance DESC, turn DESC, id)
        WHERE pinned = 1 OR kind = 'canon';
      CREATE INDEX IF NOT EXISTS idx_memory_origin ON memories (run_id, event_id, id);
      CREATE INDEX IF NOT EXISTS idx_memory_event
        ON memories (run_id, character_id, event_id);
    `);
    if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_search_keys'").get()) {
      return;
    }
    db.exec(`
      CREATE TABLE memory_search_keys (
        fts_id INTEGER PRIMARY KEY,
        memory_id TEXT NOT NULL UNIQUE REFERENCES memories(id) ON DELETE CASCADE
      );
      INSERT INTO memory_search_keys (fts_id, memory_id)
        SELECT f.rowid, f.memory_id FROM memories_fts f JOIN memories m ON m.id = f.memory_id;
      DROP TRIGGER IF EXISTS trg_memories_fts_delete;
      CREATE TRIGGER trg_memory_search_delete AFTER DELETE ON memory_search_keys
      BEGIN
        DELETE FROM memories_fts WHERE rowid = old.fts_id;
      END;
    `);
  }).immediate();
}

export function openDatabase(path: string): Database {
  if (path.length === 0) throw new Error("DATABASE_PATH_REQUIRED");
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA journal_mode = WAL");
    db.exec(schema);

    const memoryColumns = columnNames(db, "memories");
    if (!memoryColumns.has("credibility")) {
      db.exec(
        "ALTER TABLE memories ADD COLUMN credibility INTEGER NOT NULL DEFAULT 50 CHECK (credibility >= 0 AND credibility <= 100)",
      );
    }
    if (!memoryColumns.has("pinned")) {
      db.exec(
        "ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))",
      );
    }
    if (!memoryColumns.has("archived")) {
      db.exec(
        "ALTER TABLE memories ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))",
      );
    }

    const engineColumns = columnNames(db, "run_engine_state");
    if (!engineColumns.has("last_director_log_seq")) {
      db.exec(
        "ALTER TABLE run_engine_state ADD COLUMN last_director_log_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_director_log_seq >= 0)",
      );
    }
    if (!engineColumns.has("actions_since_director")) {
      db.exec(
        "ALTER TABLE run_engine_state ADD COLUMN actions_since_director INTEGER NOT NULL DEFAULT 0 CHECK (actions_since_director >= 0)",
      );
    }
    if (!engineColumns.has("director_notes")) {
      db.exec(
        "ALTER TABLE run_engine_state ADD COLUMN director_notes TEXT NOT NULL DEFAULT ''",
      );
    }

    const ledgerColumns = columnNames(db, "entity_ledger");
    if (!ledgerColumns.has("trust")) {
      db.exec(
        "ALTER TABLE entity_ledger ADD COLUMN trust INTEGER NOT NULL DEFAULT 0 CHECK (trust >= -10 AND trust <= 10)",
      );
    }
    if (!ledgerColumns.has("suspicion")) {
      db.exec(
        "ALTER TABLE entity_ledger ADD COLUMN suspicion INTEGER NOT NULL DEFAULT 0 CHECK (suspicion >= 0 AND suspicion <= 10)",
      );
    }

    prepareMemoryIndexes(db);

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export type { Database };
