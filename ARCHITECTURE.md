# Architecture

```text
web -> src/server.ts -> core + runtime-harness -> story repository + store
runtime-harness -> core
scripts -> public commands
src -X-> scripts
story packs -X-> executable TypeScript
```

The production Runtime Harness ships with the engine under `src/runtime-harness/`.
The development Harness remains under `scripts/` and may invoke only public commands.
