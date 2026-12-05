#!/usr/bin/env bash
set -euo pipefail

required=(
  AGENTS.md
  scripts/check.sh
  src/runtime-harness
)
for path in "${required[@]}"; do
  test -e "$path" || { echo "missing: $path" >&2; exit 1; }
done
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if ! bun "$script_dir/check-import-boundaries.ts" --no-code-dir "$PWD/stories" "$PWD/src" "$PWD/web"; then
  echo "production code imports development artifacts" >&2
  exit 1
fi
