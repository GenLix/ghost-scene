import { Database } from "bun:sqlite";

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
  recovery_counts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(recovery_counts_json))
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
  credibility INTEGER NOT NULL CHECK (credibility >= 0 AND credibility <= 100)
);
CREATE TABLE IF NOT EXISTS memory_tags (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag)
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
`;

export function openDatabase(path: string): Database {
  if (path.length === 0) throw new Error("DATABASE_PATH_REQUIRED");
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA journal_mode = WAL");
    db.exec(schema);
    const memoryColumns = db
      .query<{ name: string }, []>("PRAGMA table_info(memories)")
      .all();
    if (!memoryColumns.some(({ name }) => name === "credibility")) {
      db.exec(
        "ALTER TABLE memories ADD COLUMN credibility INTEGER NOT NULL DEFAULT 50 CHECK (credibility >= 0 AND credibility <= 100)",
      );
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export type { Database };
