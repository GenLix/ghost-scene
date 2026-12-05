# Ghost Scene

[简体中文](README_zh-CN.md)

> **Author the canon. Let AI inhabit it.**

A **pure single-player** AI-native interactive RPG narrative engine featuring isolated NPC memory, functional vs. AI-driven characters, deterministic world rules, and a cadence-controlled hybrid AI Director.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-v3_alpha-8b5cf6)

![Ghost Scene UI](docs/assets/ghost-scene-ui.png)

## Positioning & Architecture Philosophy

- **Pure Single-Player Only**: Ghost Scene is deliberately built for single-player narrative games — no multiplayer sync or multi-tenant server complexity.
- **Embeddable or Standalone Backend Service**: Designed to run either as a local/standalone backend service or embedded inside another game engine/platform.
- **Language-Agnostic Protocol Core**: The reference runtime is implemented in Bun + TypeScript + SQLite, while the core architecture centers on **declarative JSON story packs** and a **strict HTTP + JSON turn protocol**. Once the narrative loop is proven, the runtime can be ported or embedded in any host language.

## Core Capabilities (V3)

- **Zero-AI Deterministic Exploration**: Moving, inspecting, taking/dropping items, using scene-fixed mechanisms, and searching in-game archives execute deterministically with **0 LLM calls**, while co-located AI NPCs record silent `witnessed` memories.
- **Functional (`scripted`) vs. AI-Driven (`ai`) NPCs**: Merchants, shopkeepers, and utility NPCs run deterministic keyword/condition scripts (including `transfer_item` shop transactions) with **zero LLM calls and zero SQLite memory overhead**.
- **Public Impression vs. Private Secrets**: Characters separate `publicDescription` (visible on `inspect`) from `profile` and `secrets` (strictly private to that NPC's own context).
- **4-Tier Memory + L0 Pinned Protection + Reflection Consolidation**:
  - **L0 Pinned Anchors**: Core canonical/pinned memories (`pinned = 1`) survive 200+ turns and are never evicted by archival compaction.
  - **L1 Working Memory** + **L2 CJK/Latin FTS5 Episodic Recall** + **L3 Entity Ledger (Trust/Suspicion) & Reflection Digests** keep prompt size bounded across 200+ turns.
- **Anti-Hallucination & Spatial Reality Guardrails**:
  - Explicit `interactionChannel: "local" | "remote"` & `playerInSameLocation` ground truth prevents spatial illusions during remote communication (never leaking player location).
  - Strict distinction between **scene-fixed objects** (`placement: "scene"`, usable directly in the scene, non-takeable) and **portable hand items** (`placement: "portable"`, usable in player inventory).
  - Conversation-turn NPC anchoring (`allowedActions: [{ type: "wait" }]`) prevents NPCs from walking away mid-conversation.
  - Finite retry handling for transient HTTP errors, schema repair, and `MODEL_TIMEOUT`.
- **Hybrid Cadence Director & Living World**:
  - Passive-exploration zero-interrupt guarantee (`awakenCharacterIds` locked to `maxItems: 0` during pure exploration).
  - Structured progress awareness (`remainingBeats`, `endings`, `stagnationCount`, `timeOfDay`).
  - Deterministic `timeCycle` schedules (`schedule.relocated`, 0 LLM cost) and controlled non-secret co-located gossip diffusion.
- **Generic Item Capabilities**: Phones are no longer privileged framework features — any item can declare `communicator` (chimes, radios, phones) or `archive` (chronicles, notebooks, offline browsers) capabilities.

## Quick Start

Requires [Bun](https://bun.sh/) and an OpenAI-compatible Chat Completions endpoint (for real LLM play; offline tests & observer require no API key).

```bash
bun install
bunx playwright install chromium
cp .env.example .env
# Set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL (and optional LLM_MAX_RETRIES=1)

# Play the 12-zone text adventure demo ("Ashen Frontier" / 《灰烬边陲》)
bun run play:adventure

# Or run the default fixture server on http://localhost:8787
bun run dev
```

## Long-Horizon Observation Harnesses (200+ & 300+ Turns)

Run non-asserting diagnostic playthroughs to inspect L0 memory retention, reflection compaction, anti-hallucination probes, scripted NPC zero-memory checks, deterministic schedules, and ending convergence:

```bash
# Primary demo: 《灰烬边陲》 (stories/ashen-frontier, 210 turns)
bun run observe:adventure:offline   # Offline scripted model (0 API cost, ~0.3s)
bun run observe:adventure           # Real LLM configured in .env

# Independent holdout blind test: 《霜岭电报站》 (stories/frost-relay, 315 turns with chitchat & tinkering)
bun run observe:holdout:offline
bun run observe:holdout
```

Reports are written to `data/observations/latest.md` (human-readable) and `data/observations/latest.jsonl` (structured trace).

## How It Works

```mermaid
flowchart LR
  Client[Host Game / Web UI] --> Engine[Authoritative Single-Player Engine]
  Engine --> Rules[Deterministic World Rules & Schedules]
  Engine --> Store[SQLite + FTS5 GameStore]
  Engine --> Harness[Runtime Harness]
  Harness --> Director[Cadence Hybrid AI Director]
  Harness --> AI_NPC[Isolated AI NPCs]
  Engine --> Scripted_NPC[Zero-Cost Scripted NPCs]
  Engine --> Pack[Declarative JSON Story Pack]
```

Production Runtime Harness code lives exclusively in `src/runtime-harness/`. Development Harness checks and observation scripts live in `scripts/` and are never imported by production code.

## Story Packs

```text
stories/ashen-frontier/
├── manifest.json          # protagonist, timeCycle, directorCadence, initialItemHolders
├── world/                 # map index & lazy location chunks
├── characters/            # AI & scripted NPCs (publicDescription, profile, secrets, schedule)
├── items.json             # scene-fixed & portable items + communicator/archive capabilities
├── archives/              # lazy read-only lore pages
├── story/                 # beats, events, endings
└── assets/                # allowlisted visual assets
```

Validate any story pack before release:

```bash
bun run story:check:adventure
bun run story:check:holdout
STORY_ROOT=stories/my-story bun run story:check:release
```

## Verification

`./scripts/check.sh` is the full verification gate (import & layer boundary harness, story-pack no-code check, doc & link hygiene check, TypeScript, story validation across `fixture` / `ashen-frontier` / `frost-relay`, server & client builds, Bun unit/integration tests, Playwright E2E tests, and whitespace check).

Latest full-gate result: **363 Bun tests + 32 Playwright tests = 395 automated tests** (including the 210-turn and 315-turn offline stress playthroughs). All default tests use deterministic fake models and make zero paid API calls.

## License

Licensed under the [Apache License 2.0](LICENSE).
