# Ghost Scene GitHub Public Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish the complete framework as the public `GenLix/ghost-scene` repository with a high-conversion bilingual README, one authentic product screenshot, and an Apache-2.0 license.

**Architecture:** Documentation and release assets are prepared on the complete `feature/game-framework` worktree, then the full development gate is run. Local `main` is fast-forwarded to the verified implementation before an empty public GitHub repository is created, configured, pushed, and read back.

**Tech Stack:** Markdown, Mermaid, Apache License 2.0, Bun, Playwright CLI, Git, GitHub CLI.

## Global Constraints

- Publish as the public repository `GenLix/ghost-scene` with default branch `main`.
- Use `README.md` as the English entry point and `README_zh-CN.md` as a complete Simplified Chinese mirror.
- Use the tagline **Author the canon. Let AI inhabit it.**
- Use the exact approved GitHub description from the design specification.
- Include only an Apache-2.0 badge and an honest Early Alpha badge; do not add CI, Stars, Forks, Downloads, or performance badges.
- Use one screenshot captured from the real `stories/fixture` interface; do not create a concept mockup or GIF pipeline.
- Keep production Runtime Harness terminology distinct from the development Harness under `scripts/`.
- Do not add dependencies, CI, a hosted demo, a homepage URL, a PR, or unrelated product changes.
- Never stage `.env`, credentials, local databases, build output, Playwright output, or unrelated files.
- Run `./scripts/check.sh` before integration and publish only a clean, verified tree.

---

### Task 1: Authentic Release Assets and Apache License

**Files:**
- Create: `docs/assets/ghost-scene-ui.png`
- Create: `LICENSE`

**Interfaces:**
- Consumes: built React UI from `dist/web`, fixture server `tests/e2e/server.ts`, and the official Apache License 2.0 text.
- Produces: the stable screenshot path used by both READMEs and a root license file GitHub can detect.

- [ ] **Step 1: Confirm the isolated worktree and secret boundary**

Run from `.worktrees/game-framework`:

```bash
git status --short
git branch --show-current
git check-ignore .env
git ls-files .env
```

Expected: clean status, branch `feature/game-framework`, `.env` is ignored, and `git ls-files .env` prints nothing.

- [ ] **Step 2: Build the current UI and start the scripted fixture server**

Run:

```bash
bun run build
bun tests/e2e/server.ts
```

Keep the server in a temporary terminal session on port `8791`. This server uses the scripted model and sends no paid or private external request.

- [ ] **Step 3: Capture the real interface at a stable desktop size**

Use the bundled Playwright CLI wrapper in a named session:

```bash
/Users/tianze/.codex/skills/playwright/scripts/playwright_cli.sh --session github-readme open http://127.0.0.1:8791
/Users/tianze/.codex/skills/playwright/scripts/playwright_cli.sh --session github-readme resize 1440 900
/Users/tianze/.codex/skills/playwright/scripts/playwright_cli.sh --session github-readme snapshot
/Users/tianze/.codex/skills/playwright/scripts/playwright_cli.sh --session github-readme screenshot
/Users/tianze/.codex/skills/playwright/scripts/playwright_cli.sh --session github-readme close
```

The snapshot must show `雾村`, `村口`, the scene art, movement controls, and visible NPCs. Move the generated PNG to `docs/assets/ghost-scene-ui.png`, inspect it with `view_image`, and stop the temporary fixture server. Do not keep `.playwright-cli`, test-result, or browser-session artifacts.

- [ ] **Step 4: Add the complete Apache License 2.0 text**

Read the canonical text from either <https://www.apache.org/licenses/LICENSE-2.0.txt> or `gh api licenses/apache-2.0 --jq .body`, then create `LICENSE` with that text verbatim. The first lines must be:

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/
```

Do not add a separate `NOTICE` file because this repository has no required third-party notice text.

- [ ] **Step 5: Verify both assets**

Run:

```bash
file docs/assets/ghost-scene-ui.png
sips -g pixelWidth -g pixelHeight docs/assets/ghost-scene-ui.png
rg -n "Apache License|Version 2.0|END OF TERMS AND CONDITIONS" LICENSE
git diff --check
git status --short
```

Expected: a valid PNG at `1440 × 900`, the canonical license markers are present, and only the screenshot and `LICENSE` are new.

- [ ] **Step 6: Commit the release assets**

```bash
git add LICENSE docs/assets/ghost-scene-ui.png
git commit -m "docs: add public release assets"
```

---

### Task 2: English and Chinese README Entry Points

**Files:**
- Modify: `README.md`
- Create: `README_zh-CN.md`

**Interfaces:**
- Consumes: `docs/assets/ghost-scene-ui.png`, `LICENSE`, `.env.example`, package scripts, and the verified project behavior documented in the approved design.
- Produces: synchronized English and Simplified Chinese GitHub landing pages.

- [ ] **Step 1: Replace the English hero section with the approved identity**

The top of `README.md` must contain this information in this order:

```markdown
# Ghost Scene

[简体中文](README_zh-CN.md)

> **Author the canon. Let AI inhabit it.**

An AI-native interactive fiction engine for autonomous NPCs, private memory, and director-guided stories.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-early_alpha-8b5cf6)

![Ghost Scene running the Mist Village fixture](docs/assets/ghost-scene-ui.png)
```

Immediately follow it with a short paragraph stating that Ghost Scene is a server-authoritative Bun/TypeScript framework where authors own canonical facts and AI inhabits bounded NPC and Director roles.

- [ ] **Step 2: Write the complete English body**

Use these exact top-level sections and preserve the order:

```markdown
## Why Ghost Scene?
## Quick Start
## How It Works
## Story Packs
## Player Experience
## Safety and Memory Isolation
## Verification
## Current Scope
## Contributing
## License
```

`Why Ghost Scene?` must explain private NPC memory, the bounded AI Director, authoritative atomic turns, and declarative story packs. `Quick Start` must use:

```bash
bun install
bunx playwright install chromium
cp .env.example .env
# Set LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL.
bun run dev
```

`How It Works` must include this Mermaid graph:

```mermaid
flowchart LR
  UI[Browser Client] --> Engine[Game Engine]
  Engine --> Rules[World Rules]
  Engine --> Harness[Runtime Harness]
  Harness --> Director[AI Director]
  Harness --> NPCs[Isolated NPC Contexts]
  Engine --> Pack[Declarative Story Pack]
```

`Story Packs` must show the `manifest`, `world`, `characters`, `items`, `story`, optional `phone`, and `assets` directories and include:

```bash
STORY_ROOT=stories/my-story bun run story:check:release
```

`Verification` must identify `./scripts/check.sh` as the sole full gate and report the fresh final counts as `321 Bun tests + 32 Playwright tests = 353 automated tests` only if the final gate reproduces those counts. `Current Scope` must include every honest boundary from the approved design and identify “Mist Village” as a compact validation fixture.

- [ ] **Step 3: Write the aligned Simplified Chinese mirror**

`README_zh-CN.md` begins with:

```markdown
# Ghost Scene

[English](README.md)

> **由作者定义世界，让 AI 活在其中。**

一个面向自主 NPC、私有记忆与 AI 导演引导剧情的 AI 原生交互叙事引擎。
```

It must use the same badges, screenshot, commands, Mermaid graph, factual claims, section order, test counts, and limitations as the English README. Translate the prose faithfully rather than shortening or adding claims.

- [ ] **Step 4: Verify alignment and local links**

Run:

```bash
test -f docs/assets/ghost-scene-ui.png
test -f LICENSE
rg -n "README_zh-CN.md|Author the canon|Apache--2.0|ghost-scene-ui.png|scripts/check.sh|353 automated tests" README.md
rg -n "README.md|由作者定义世界|Apache--2.0|ghost-scene-ui.png|scripts/check.sh|353" README_zh-CN.md
git diff --check
git status --short
```

Expected: every marker is present, local targets exist, and only the two README files are changed.

- [ ] **Step 5: Commit the bilingual landing pages**

```bash
git add README.md README_zh-CN.md
git commit -m "docs: publish bilingual project README"
```

---

### Task 3: Full Gate and Local Main Integration

**Files:**
- Modify through fast-forward only: local branch `main`

**Interfaces:**
- Consumes: the committed release assets and bilingual READMEs on `feature/game-framework`.
- Produces: a verified local `main` pointing at the exact complete release commit.

- [ ] **Step 1: Run the complete project gate from the feature worktree**

Run normally, without `BUN_OPTIONS` or a real-model smoke command:

```bash
./scripts/check.sh
```

Expected: Harness checks, TypeScript, story validation, server/client build, all Bun tests, all 32 browser tests, and `git diff --check` pass. Record the exact Bun test and assertion counts. If they differ from the README, update both READMEs together, rerun the gate, and amend the README commit.

- [ ] **Step 2: Verify the publication tree contains no local or secret files**

Run:

```bash
git status --short
git ls-files .env data dist test-results playwright-report output
git grep -n -E '^[[:space:]]*(export[[:space:]]+)?LLM_API_KEY=[^[:space:]#][^[:space:]]*' -- ':!README*' ':!.env.example'
```

Expected: clean status, no generated paths are tracked, and no non-empty configured key assignment is found.

- [ ] **Step 3: Fast-forward local main from the primary checkout**

Run from `/Users/tianze/Desktop/multica/ghost_scence`:

```bash
git status --short
git merge --ff-only feature/game-framework
```

Expected: the clean `main` branch advances without a merge commit and now contains the complete implementation.

- [ ] **Step 4: Prove both worktrees resolve to the same release commit**

Run `git rev-parse HEAD` in both the primary checkout and `.worktrees/game-framework`.

Expected: identical commit IDs and clean status in both worktrees.

---

### Task 4: Create, Configure, Push, and Read Back GitHub

**Files:**
- External state: public repository `GenLix/ghost-scene`
- Local Git configuration: remote `origin`

**Interfaces:**
- Consumes: verified local `main` and authenticated GitHub CLI account `GenLix` using SSH.
- Produces: the public GitHub repository, configured discovery metadata, and an upstream-tracking local `main`.

- [ ] **Step 1: Reconfirm account, repository availability, branch, and remote state**

Run from the primary checkout outside the sandbox where macOS Keychain access is available:

```bash
gh auth status
gh repo view GenLix/ghost-scene --json nameWithOwner
git branch --show-current
git remote -v
```

Expected: authenticated as `GenLix`, the repository lookup reports that it does not exist, the branch is `main`, and no remote is configured. If the repository exists, stop rather than overwriting it.

- [ ] **Step 2: Create the empty public repository**

Run:

```bash
gh repo create GenLix/ghost-scene --public --description "Build story-driven single-player games where every NPC thinks, remembers privately, and advances a creator-authored plot."
git remote add origin git@github.com:GenLix/ghost-scene.git
```

Expected: GitHub returns the new repository URL and local `origin` points to that exact SSH URL.

- [ ] **Step 3: Push the verified main branch directly**

Run:

```bash
git push -u origin main
```

Expected: `main` is created remotely and local `main` tracks `origin/main`. Do not create a pull request.

- [ ] **Step 4: Apply the approved discovery metadata**

Run:

```bash
gh repo edit GenLix/ghost-scene \
  --description "Build story-driven single-player games where every NPC thinks, remembers privately, and advances a creator-authored plot." \
  --add-topic ai-game \
  --add-topic game-engine \
  --add-topic interactive-fiction \
  --add-topic narrative-engine \
  --add-topic generative-agents \
  --add-topic ai-agents \
  --add-topic npc-ai \
  --add-topic npc-memory \
  --add-topic stateful-agents \
  --add-topic storytelling \
  --add-topic text-adventure \
  --add-topic horror-game \
  --add-topic typescript \
  --add-topic bun \
  --add-topic react \
  --add-topic sqlite
```

Do not set a homepage URL.

- [ ] **Step 5: Read back every publication requirement**

Run:

```bash
gh repo view GenLix/ghost-scene --json nameWithOwner,url,visibility,defaultBranchRef,description,repositoryTopics,licenseInfo
gh api repos/GenLix/ghost-scene/readme --jq '.name + " " + .html_url'
gh api repos/GenLix/ghost-scene/contents/README_zh-CN.md --jq '.name + " " + .html_url'
gh api repos/GenLix/ghost-scene/license --jq '.license.spdx_id + " " + .html_url'
git status -sb
git remote -v
```

Expected: public visibility, default branch `main`, exact description, all 16 Topics, `README.md`, `README_zh-CN.md`, SPDX ID `Apache-2.0`, clean local status, and `main...origin/main` with no divergence. If license detection is briefly delayed, retry the license readback three times with one second between attempts.

- [ ] **Step 6: Report the public result**

Return the repository URL, final commit ID, verification counts, and readback status. State explicitly that no PR, homepage, CI badge, external model call, secret, or generated local artifact was added.
