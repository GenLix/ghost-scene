#!/usr/bin/env bash
set -euo pipefail
./scripts/check-harness.sh
bun scripts/check-docs.ts
bunx tsc --noEmit
bun test --path-ignore-patterns='tests/e2e/**'
bun run story:check
bun run story:check:adventure
bun run story:check:holdout
bun run build
bunx playwright test tests/e2e/game.spec.ts
git diff --check
