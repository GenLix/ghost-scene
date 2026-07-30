#!/usr/bin/env bash
set -euo pipefail
./scripts/check-harness.sh
bunx tsc --noEmit
bun test --path-ignore-patterns='tests/e2e/**'
bun run story:check
bun run build
bunx playwright test tests/e2e/game.spec.ts
git diff --check
