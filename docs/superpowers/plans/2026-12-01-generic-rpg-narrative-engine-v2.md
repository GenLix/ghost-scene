# Ghost Scene V2 Generic RPG Narrative Engine Implementation Plan

**Spec:** `docs/superpowers/specs/2026-12-01-generic-rpg-narrative-engine-v2-design.md`

**Execution Discipline:** Every phase follows red-green tests, preserves `ARCHITECTURE.md` import boundaries (`src/` and `web/` never import `scripts/` or `tests/`), keeps production Runtime Harness strictly under `src/runtime-harness/`, and ends with full `./scripts/check.sh` verification.

## Phase 1: Storage Abstraction (`GameStore`), World Log, 4-Tier Memory & Resilient AI Caller

1. **Database schema & tokenizer (`src/store/database.ts`, `src/store/tokenize.ts`)**:
   - Add indexes on `memories` and `memory_tags`.
   - Add `pinned` / `archived` columns on `memories`, `memories_fts` FTS5 table, `world_log`, `character_directions`, `entity_ledger`, and `run_engine_state` director cursor columns (`last_director_log_seq`, `actions_since_director`, `director_notes`).
   - Add deterministic CJK + Latin tokenizer for FTS5 indexing & querying.
2. **Storage interface (`src/store/store.ts`, `src/store/sqlite-store.ts`, `src/store/runs.ts`)**:
   - Define `GameStore` interface covering runs, discoveries, turn idempotency, `world_log`, tiered memories + FTS5, `character_directions`, `entity_ledger`, and atomic turn commits.
   - Implement `SqliteGameStore` and expose `createSqliteStore(db)` so `server.ts`, `view.ts`, `retrieve.ts`, and `run-turn.ts` stop running ad-hoc SQL directly.
3. **4-Tier budgeted memory & compaction (`src/core/perception.ts`)**:
   - Extend `MemoryKind` with `"canon" | "inference"`.
   - Implement budgeted L0 (pinned/canon) + L1 (recent working memory) + L2 (FTS5 + tag/location episodic retrieval) + L3 (inferences cap + automatic epoch compaction).
   - Add red-green long-run tests verifying recent dialogue is never evicted by 30+ high-importance events and 50-turn-old keywords are recalled via FTS5 with strict owner isolation.
4. **Resilient AI JSON caller (`src/ai/call-json.ts`)**:
   - Support stripping Markdown JSON code fences (` ```json ... ``` `) alongside single `<think>...</think>` blocks.
   - Export `createJsonCaller(config)` with bounded retry on transient 429/5xx and schema-repair retry while keeping existing `callJson` contract intact.

## Phase 2: Deterministic Exploration, Silent Witnessing & Rule Completeness

1. **Zero-AI exploration + Silent Witnessing (`src/runtime-harness/run-turn.ts`)**:
   - Exploration actions (`move`, `inspect`, `take`, `drop`, `item.search`) do NOT invoke NPC models unless explicitly awakened by a Director event.
   - Visible present NPCs silently receive private `witnessed` memories of exploration actions.
   - Re-evaluate `applyEligibleBeats` after story/director events so chained beats fire in the same turn.
2. **Rule completeness (`src/core/rules.ts`, `src/runtime-harness/run-turn.ts`, `src/api/view.ts`)**:
   - Output location and public character descriptions on `inspect`.
   - Enforce `manifest.capabilities.inventory: false` across validation and view projection.
   - Support optional `ASSET_SIGNING_SECRET` env var in `src/server.ts`.

## Phase 3: Itemized Device Capabilities (Replacing Hardcoded Top-Level Phone)

1. **Story schema & repository (`src/story/schema.ts`, `src/story/repository.ts`, `src/story/validate.ts`)**:
   - Add `capabilities` (`communicator`, `archive`) to `ItemSchema`.
   - Make `manifest.capabilities.phone` optional (legacy compatibility); validate item-owned archive page files and contact references.
   - Add `loadArchivePage(itemId, pageId)` on `StoryRepository`.
2. **Action contracts, rules & API (`src/contracts.ts`, `src/core/rules.ts`, `src/runtime-harness/run-turn.ts`, `src/api/view.ts`, `src/server.ts`)**:
   - Add `item.search` and `item.communicate` actions validated against player-held items' capabilities.
   - Expose `GET /api/game/item?runId=...&itemId=...` returning `ItemDeviceView` (contacts, history, archive pages, custom labels).
   - Migrate `stories/fixture` so `"phone"` is a player-held item in `items.json` with `communicator` + `archive` capabilities, removing top-level `manifest.capabilities.phone` requirement.
   - Add tests verifying a phone-free fantasy RPG story pack (e.g., with a "传音玉简" item or no communicator at all) validates and runs cleanly.

## Phase 4: Configurable Director Cadence, Hybrid Director & Anti-Hallucination NPC Actor

1. **Director Cadence & World Log (`src/story/schema.ts`, `src/runtime-harness/run-turn.ts`)**:
   - Add optional `directorCadence` (`onLocationChange`, `everyNActions`, `onInteraction`, `onWait`) to `ManifestSchema`.
   - Write every committed player/world turn into `world_log` and feed incremental entries since `last_director_log_seq` to the Director when woken by cadence or mandatory interrupts (`blocked_goal`, `stalled`, `phase_entry`).
2. **Hybrid Director (`src/runtime-harness/director.ts`, `src/runtime-harness/run-turn.ts`)**:
   - Extend `DirectorInput` with public `worldState`, `recentWorldLog`, and `directorNotes`.
   - Extend `DirectorPlan` with validated `relocations`, private `characterDirections` (`objective`, `guidance`, `ttlTurns`), and `directorNotes`.
   - Enforce blocked-character and valid-location rules on `relocations`; persist private `characterDirections` per character with TTL expiration.
3. **Anti-Hallucination NPC Actor (`src/runtime-harness/npc.ts`, `src/runtime-harness/run-turn.ts`)**:
   - Structure NPC payload with explicit `groundTruth`, private `stageDirection`, `knownEntities`, `entityLedger`, and evidence-typed `memories`.
   - Store NPC `belief` as `kind: "inference"` (never `"experienced"`) and update per-entity ledger safely.
   - Add long-run (60-turn) anti-forgetting, anti-hallucination, and cross-character isolation tests.

## Phase 5: HTML Prototype Upgrade & Full Gate Verification

1. **Web Client (`web/src/`)**:
   - Add narrative chronicle history (`recentHistory`) and cross-tab latest-turn feedback bar.
   - Replace hardcoded `PhonePanel` with generic `ItemDevicePanel` driven by item capabilities (dynamically titled by item name/label, completely hidden when no capable item is held).
   - Upgrade `MapPanel` with a lightweight SVG confirmed-map graph highlighting the player's current location.
   - Add localized Chinese error messages, restart confirmation, empty-input guards, and `.gitignore` `.DS_Store`.
2. **Verification**:
   - Update affected tests and Playwright E2E suite (`tests/e2e/game.spec.ts`).
   - Run full `./scripts/check.sh` and confirm 100% pass.
