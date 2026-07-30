#!/usr/bin/env bash
set -euo pipefail

required=(
  AGENTS.md
  ARCHITECTURE.md
  docs/superpowers/specs/2026-07-29-interactive-horror-game-framework-design.md
  docs/superpowers/plans/2026-07-30-game-framework-foundation.md
  scripts/check.sh
  src/runtime-harness
)
for path in "${required[@]}"; do
  test -e "$path" || { echo "missing: $path" >&2; exit 1; }
done
for root in src web; do
  test -d "$root" || continue
  if rg -n "from [\"'][^\"']*(scripts|tests|fixtures|checkpoints|validation[-_ ]artifacts)/|import\\([\"'][^\"']*(scripts|tests|fixtures|checkpoints|validation[-_ ]artifacts)/" "$root"; then
    echo "production code imports development artifacts" >&2
    exit 1
  fi
done
