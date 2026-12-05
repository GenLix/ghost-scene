# Repository contract

- Production Runtime Harness lives in `src/runtime-harness/`; development checks/scripts live in `scripts/` (enforced by `./scripts/check-harness.sh`).
- Use red-green tests and end every task with `./scripts/check.sh`.
- Turn recurring failures into tests or lints, never new prose; do not commit one-off plans/specs (enforced by `scripts/check-docs.ts`).
