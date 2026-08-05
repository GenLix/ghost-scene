# Ghost Scene GitHub Public Release Design

Date: 2026-08-06
Status: Approved

## Outcome

Publish the complete interactive horror game framework as the public GitHub repository `GenLix/ghost-scene`. The release must present the working product clearly, improve legitimate GitHub discoverability, and avoid unsupported claims.

## Repository identity

- Repository: `GenLix/ghost-scene`
- Visibility: public
- Default branch: `main`
- License: Apache License 2.0
- Product name: Ghost Scene
- Tagline: **Author the canon. Let AI inhabit it.**
- GitHub description: `Build story-driven single-player games where every NPC thinks, remembers privately, and advances a creator-authored plot.`
- Release status: Early Alpha

The repository uses the short brand name for recall and puts searchable terms in the subtitle, description, README, and Topics. The existing local directory spelling `ghost_scence` must not appear as the public product name.

## Audience and positioning

The primary audience is developers and narrative designers building AI-assisted single-player interactive fiction. The README must distinguish Ghost Scene from unconstrained AI chat and generic role-play tools:

1. Authors define the canon, legal events, recovery routes, and endings.
2. NPCs receive only their own profile, state, perceptions, and private memories.
3. The AI Director selects from authored possibilities but cannot rewrite world rules.
4. The server validates structured actions and commits each turn atomically.
5. Declarative story packs are replaceable, lazily loaded, and release-validated through fixed solution replays.

The project must be described as a working framework with an end-to-end validation story, not as a completed commercial horror game or a production-ready hosted service.

## README structure

`README.md` is the English primary entry point. `README_zh-CN.md` is a complete Simplified Chinese mirror, and each file links to the other at the top. Their claims, commands, limitations, and section order remain aligned.

The documents use this order:

1. Product name, language link, tagline, searchable one-sentence definition, Apache-2.0 badge, and Early Alpha badge.
2. One real screenshot captured from the running `stories/fixture` interface.
3. Four differentiators: private NPC memory, bounded AI Director, authoritative atomic turns, and declarative story packs.
4. A copyable quick start using Bun, Chromium, `.env.example`, and `bun run dev`.
5. A three-layer architecture diagram covering the browser client, game engine with Runtime Harness, and story pack.
6. A minimal story-pack example and release-validation command.
7. Current map, inventory, optional phone, fixed browser content, and persistent notebook capabilities.
8. Prompt-injection, private-memory, model-output, persistence, and deployment boundaries.
9. Fresh verification results from `./scripts/check.sh`.
10. Current limitations, roadmap, contributing guidance, and Apache-2.0 notice.

The first release uses one strong static screenshot at `docs/assets/ghost-scene-ui.png`. It does not add a GIF production pipeline. A short gameplay animation can be added later when a stable public demo sequence exists.

## Honest boundaries

The README must state that:

- the included “Mist Village” story is a compact end-to-end framework fixture rather than a full commercial game;
- real NPC and Director responses require a compatible Chat Completions endpoint and may incur provider cost;
- the default tests use scripted fake models and make no paid calls;
- the server currently uses one Bun process and SQLite;
- anonymous installation IDs are not authentication, so public hosting needs an external identity and rate-limiting gateway;
- multiplayer, combat, real-time chases, Godot, real internet browsing, cloud sync, multiple save slots, and the AI authoring assistant are outside the current release.

The README must not claim production readiness, guaranteed performance, downloads, community size, or CI status. It must not add Stars or Forks badges. Test counts are included only after a fresh full verification run.

## GitHub discovery settings

Set these Topics after repository creation:

`ai-game`, `game-engine`, `interactive-fiction`, `narrative-engine`, `generative-agents`, `ai-agents`, `npc-ai`, `npc-memory`, `stateful-agents`, `storytelling`, `text-adventure`, `horror-game`, `typescript`, `bun`, `react`, `sqlite`

No homepage URL is configured until a real public demo or documentation site exists.

## Publication flow

The complete implementation currently lives on `feature/game-framework`; the local `main` branch contains only the earlier design artifacts. Publication therefore proceeds as follows:

1. Add the two READMEs, real screenshot, and complete Apache-2.0 `LICENSE` on `feature/game-framework`.
2. Run `./scripts/check.sh` without an external model override and record the fresh Bun and Playwright counts.
3. Commit only the intended public-release files.
4. Fast-forward local `main` to `feature/game-framework` so the published default branch contains the complete implementation and its history.
5. Create the empty public repository `GenLix/ghost-scene`, add it as `origin`, and push local `main` directly.
6. Configure the approved description and Topics.
7. Read back the repository metadata and rendered files to verify the default branch, visibility, README entry points, Apache-2.0 detection, and Topics.

No pull request is created for the initial publication because the user requested a direct new-repository release. The existing worktree and feature branch remain in place.

## Verification and success criteria

Publication is complete only when all of the following are true:

- `./scripts/check.sh` exits successfully after the README, screenshot, and license changes;
- `git diff --check` reports no whitespace errors;
- `main` contains the complete implementation and the public-release commit;
- `GenLix/ghost-scene` is public with `main` as its default branch;
- GitHub renders the English README by default and the Chinese mirror is reachable;
- GitHub identifies the repository license as Apache-2.0;
- the description and all approved Topics match this design;
- no `.env`, API key, local database, Playwright artifact, build output, or unrelated file is committed;
- the local checkout and linked worktree are clean after publication.
