#!/usr/bin/env bash
set -euo pipefail
./scripts/check-harness.sh
bunx tsc --noEmit
bun test
bun run story:check
bun run build
git diff --check
