import { validateStory } from "./validate";

const root = process.argv[2] ?? process.env.STORY_ROOT;
if (!root) {
  console.error("usage: bun src/story/cli.ts <story-root>");
  process.exit(2);
}

const diagnostics = await validateStory(root);
for (const item of diagnostics) {
  console.error(`${item.code} ${item.path}: ${item.message}`);
}
process.exit(diagnostics.length === 0 ? 0 : 1);
