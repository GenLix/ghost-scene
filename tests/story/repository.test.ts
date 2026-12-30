import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StoryRepository } from "../../src/story/repository";
import { validateStory } from "../../src/story/validate";

function copyFixture(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `ghost-${label}-`));
  cpSync("stories/fixture", root, { recursive: true });
  return root;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

async function crossSchemaAliasStory(): Promise<StoryRepository> {
  const root = copyFixture("cross-schema-alias");
  const indexPath = join(root, "story/index.json");
  const index = readJson(indexPath);
  index.beats[0].id = "village_gate";
  index.beats[0].file = "world/village_gate.json";
  writeJson(indexPath, index);
  return StoryRepository.open(root);
}

async function assetLocationAliasStory(
  label: string,
): Promise<{ story: StoryRepository; path: string }> {
  const root = copyFixture(label);
  const path = "assets/village-gate.json";
  cpSync(join(root, "world/village_gate.json"), join(root, path));
  const indexPath = join(root, "world/index.json");
  const index = readJson(indexPath);
  index.locations[0].file = path;
  writeJson(indexPath, index);
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push(path);
  writeJson(manifestPath, manifest);
  return { story: await StoryRepository.open(root), path };
}

test("story identities are authored and strict", async () => {
  const story = await StoryRepository.open("stories/fixture");

  expect(story.manifest.protagonist).toEqual({
    id: "player",
    name: "沈砚",
    background: "受失踪者家属委托，独自来到雾村调查。",
    abilities: ["现场观察", "基础取证"],
    relationships: [
      { characterId: "lin_qiu", description: "失踪者的旧友，也是调查线人。" },
      { characterId: "chief", description: "被调查的村长。" },
    ],
  });
  expect(await story.loadCharacter("lin_qiu")).toMatchObject({
    abilities: ["熟悉雾村旧路"],
    relationships: [
      { characterId: "player", description: "协助调查的外来者。" },
      { characterId: "chief", description: "对其有所戒备的村长。" },
    ],
  });
});

test("opening a story rejects a renamed protagonist identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-protagonist-id-"));
  cpSync("stories/fixture", root, { recursive: true });
  const manifestPath = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.protagonist.id = "hero";
  writeFileSync(manifestPath, JSON.stringify(manifest));

  await expect(StoryRepository.open(root)).rejects.toThrow();
});

test("opening a story reads indexes but not character or location chunks", async () => {
  const story = await StoryRepository.open("stories/fixture");
  expect(story.readTrace()).toEqual([
    "manifest.json",
    "world/index.json",
    "characters/index.json",
    "story/index.json",
  ]);
  expect(story.storyIndex.solutionFile).toBe("story/solution.json");
  expect(story.readTrace()).not.toContain("story/solution.json");

  await story.loadCharacter("lin_qiu");
  expect(story.readTrace().some((path) => path.endsWith("lin_qiu.json"))).toBe(true);
  expect(story.readTrace().some((path) => path.endsWith("chief.json"))).toBe(false);
  expect(story.readTrace().some((path) => path.endsWith("village_gate.json"))).toBe(false);
  expect(story.readTrace()).not.toContain("story/solution.json");
});

test("lazy reads stay under the canonical root after the configured symlink is retargeted", async () => {
  const first = copyFixture("canonical-root-first");
  const second = copyFixture("canonical-root-second");
  const secondChiefPath = join(second, "characters/chief.json");
  const secondChief = readJson(secondChiefPath);
  secondChief.name = "第二包村长";
  writeJson(secondChiefPath, secondChief);
  const link = join(mkdtempSync(join(tmpdir(), "ghost-story-link-")), "story");
  symlinkSync(first, link, "dir");
  const story = await StoryRepository.open(link);

  unlinkSync(link);
  symlinkSync(second, link, "dir");

  expect((await story.loadCharacter("chief")).name).toBe("村长");
});

test("entity loaders resolve indexed chunks once", async () => {
  const story = await StoryRepository.open("stories/fixture");

  expect((await story.loadLocation("village_gate")).id).toBe("village_gate");
  expect((await story.loadBeat("opening")).id).toBe("opening");
  expect((await story.loadEvent("power_cut_escape")).id).toBe("power_cut_escape");
  await story.loadLocation("village_gate");

  expect(story.readTrace().filter((path) => path.endsWith("village_gate.json"))).toHaveLength(1);
  expect(story.readTrace().some((path) => path.startsWith("phone/"))).toBe(false);
});

test("same-schema same-authority concurrent loads share one physical read", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const [left, right] = await Promise.all([
    story.loadLocation("village_gate"),
    story.loadLocation("village_gate"),
  ]);

  expect(left).toEqual(right);
  expect(
    story
      .readTrace()
      .filter((path) => path === "world/village_gate.json"),
  ).toHaveLength(1);
});

test("serial cross-schema aliases cannot reuse a cached resource", async () => {
  const story = await crossSchemaAliasStory();
  await story.loadLocation("village_gate");

  await expect(story.loadBeat("village_gate")).rejects.toThrow(
    "STORY_RESOURCE_TYPE_MISMATCH",
  );
  expect(story.loadedLocation("village_gate")).toMatchObject({
    id: "village_gate",
  });
  expect(story.loadedBeat("village_gate")).toBeUndefined();
});

test("concurrent cross-schema aliases fail without poisoning the valid read", async () => {
  const story = await crossSchemaAliasStory();
  const results = await Promise.allSettled([
    story.loadLocation("village_gate"),
    story.loadBeat("village_gate"),
  ]);

  expect(results.map(({ status }) => status)).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(
    results[1]?.status === "rejected"
      ? String(results[1].reason)
      : "missing rejection",
  ).toContain("STORY_RESOURCE_TYPE_MISMATCH");
  expect(story.loadedLocation("village_gate")).toMatchObject({
    id: "village_gate",
  });
  expect(story.loadedBeat("village_gate")).toBeUndefined();
});

test("a cross-schema items alias cannot evict the loaded world index", async () => {
  const root = copyFixture("items-world-index-alias");
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.itemsFile = "world/index.json";
  writeJson(manifestPath, manifest);
  const story = await StoryRepository.open(root);

  await expect(story.loadItems()).rejects.toThrow(
    "STORY_RESOURCE_TYPE_MISMATCH",
  );
  expect(story.worldIndex.locations.map(({ id }) => id)).toEqual([
    "village_gate",
    "ancestral_hall",
  ]);
  expect(story.loadedItems()).toBeUndefined();
});

test("serial asset and JSON aliases reject cross-type cache reuse in both directions", async () => {
  const jsonFirst = await assetLocationAliasStory("json-then-asset");
  const location = await jsonFirst.story.loadLocation("village_gate");
  await expect(jsonFirst.story.loadAsset(jsonFirst.path)).rejects.toThrow(
    "STORY_RESOURCE_TYPE_MISMATCH",
  );
  expect(jsonFirst.story.loadedLocation("village_gate")).toBe(location);
  expect(jsonFirst.story.loadedLocation("village_gate")).not.toBeInstanceOf(
    Blob,
  );

  const assetFirst = await assetLocationAliasStory("asset-then-json");
  const asset = await assetFirst.story.loadAsset(assetFirst.path);
  await expect(assetFirst.story.loadLocation("village_gate")).rejects.toThrow(
    "STORY_RESOURCE_TYPE_MISMATCH",
  );
  expect(await assetFirst.story.loadAsset(assetFirst.path)).toBe(asset);
  expect(assetFirst.story.loadedLocation("village_gate")).toBeUndefined();
});

test("a JSON-first concurrent alias rejects the asset without overwriting the location", async () => {
  const { story, path } = await assetLocationAliasStory("concurrent-json-first");
  const results = await Promise.allSettled([
    story.loadLocation("village_gate"),
    story.loadAsset(path),
  ]);

  expect(results.map(({ status }) => status)).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(
    results[1]?.status === "rejected"
      ? String(results[1].reason)
      : "missing rejection",
  ).toContain("STORY_RESOURCE_TYPE_MISMATCH");
  expect(story.loadedLocation("village_gate")).toBe(
    results[0]?.status === "fulfilled" ? results[0].value : undefined,
  );
  expect(story.loadedLocation("village_gate")).not.toBeInstanceOf(Blob);
  expect(story.readTrace().filter((read) => read === path)).toHaveLength(1);
});

test("an asset-first concurrent alias rejects JSON without overwriting the blob", async () => {
  const { story, path } = await assetLocationAliasStory("concurrent-asset-first");
  const results = await Promise.allSettled([
    story.loadAsset(path),
    story.loadLocation("village_gate"),
  ]);

  expect(results.map(({ status }) => status)).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(
    results[1]?.status === "rejected"
      ? String(results[1].reason)
      : "missing rejection",
  ).toContain("STORY_RESOURCE_TYPE_MISMATCH");
  const asset = results[0];
  if (asset?.status !== "fulfilled") throw new Error("missing asset");
  expect(asset.value).toBeInstanceOf(Blob);
  expect(story.loadedLocation("village_gate")).toBeUndefined();
  expect(await story.loadAsset(path)).toBe(asset.value);
  expect(story.readTrace().filter((read) => read === path)).toHaveLength(1);
});

test("same-asset concurrent loads share one blob read and trace", async () => {
  const story = await StoryRepository.open("stories/fixture");
  const path = "assets/village-gate.svg";
  const [left, right] = await Promise.all([
    story.loadAsset(path),
    story.loadAsset(path),
  ]);

  expect(left).toBe(right);
  expect(story.readTrace().filter((read) => read === path)).toHaveLength(1);
});

test("a failed shared asset claim clears so the corrected file can retry", async () => {
  const root = copyFixture("asset-retry");
  const path = "assets/retry.svg";
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.assets.push(path);
  writeJson(manifestPath, manifest);
  const story = await StoryRepository.open(root);

  const failures = await Promise.allSettled([
    story.loadAsset(path),
    story.loadAsset(path),
  ]);
  expect(failures.map(({ status }) => status)).toEqual([
    "rejected",
    "rejected",
  ]);

  writeFileSync(join(root, path), "<svg>retry</svg>");
  await expect(story.loadAsset(path).then((asset) => asset.text())).resolves.toBe(
    "<svg>retry</svg>",
  );
  expect(story.readTrace().filter((read) => read === path)).toHaveLength(1);
});

test("a phone index alias never exposes a cached world index", async () => {
  const root = copyFixture("phone-world-index-alias");
  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.capabilities.phone.index = "world/index.json";
  writeJson(manifestPath, manifest);
  const story = await StoryRepository.open(root);

  await expect(story.loadPhoneIndex()).rejects.toThrow(
    "STORY_RESOURCE_TYPE_MISMATCH",
  );
  expect(story.loadedPhoneIndex()).toBeUndefined();
  expect(story.worldIndex.locations).toHaveLength(2);
});

test("authored visual metadata loads without reading asset bytes", async () => {
  const root = copyFixture("visual-metadata");
  const eventPath = join(root, "story/events/mist_bell.json");
  const event = readJson(eventPath);
  event.image = "assets/truth-revealed.svg";
  writeJson(eventPath, event);
  const story = await StoryRepository.open(root);

  expect(story.worldIndex.formalMapImage).toBe("assets/village-map.svg");
  expect(story.worldIndex.formalMapConditions).toEqual([
    { type: "flag", id: "hall_entered", equals: true },
  ]);
  expect((await story.loadCharacter("lin_qiu")).image).toBe(
    "assets/lin-qiu.svg",
  );
  expect((await story.loadBeat("truth_revealed")).image).toBe(
    "assets/truth-revealed.svg",
  );
  expect((await story.loadEvent("mist_bell")).image).toBe(
    "assets/truth-revealed.svg",
  );
  expect(story.readTrace().some((path) => path.startsWith("assets/"))).toBe(
    false,
  );
});

test("enabled phone content loads its index and page on demand", async () => {
  const story = await StoryRepository.open("stories/fixture");

  expect((await story.loadPhoneIndex()).browser).toBe(true);
  expect((await story.loadPhoneIndex()).history).toBe(true);
  expect((await story.loadPhonePage("missing_person")).title).toBe("失踪人口档案");
  expect(story.readTrace().filter((path) => path === "phone/index.json")).toHaveLength(1);
});

for (const source of ["phone", "second item"]) {
  test(`archive IDs cannot re-open locked content through a ${source} with the same page ID`, async () => {
    const root = copyFixture("page-collision");
    const index = readJson(join(root, "phone/index.json"));
    const path = join(root, "items.json");
    const items = readJson(path);
    const page = { ...index.pages[0] };
    if (source === "second item") page.id = "shared";
    for (const item of items.slice(0, source === "phone" ? 1 : 2)) {
      const file = `phone/pages/${item.id}.json`;
      item.capabilities = { archive: { pages: [{
        ...page, file,
        conditions: [{ type: "flag", id: "locked_opened", equals: true }],
      }] } };
      writeJson(join(root, file), { id: page.id, title: "密件", body: "未解锁的密件正文" });
    }
    writeJson(path, items);
    const story = await StoryRepository.open(root);
    await expect(story.loadItemArchivePage(items[0].id, page.id)).rejects.toThrow("DUPLICATE_PAGE_ID");
    if (source === "phone") {
      const cold = await StoryRepository.open(root);
      await expect(cold.loadPhonePage(page.id)).rejects.toThrow("DUPLICATE_PAGE_ID");
    }
    expect(story.readTrace()).not.toContain(`phone/pages/${items[0].id}.json`);
    expect((await validateStory(root)).some(({ code, message }) =>
      code === "DUPLICATE_ID" && message.includes(page.id))).toBe(true);
  });
}

test("duplicate contacts cannot give the view and the action validator opposite permissions", async () => {
  const root = copyFixture("contact-duplicates");
  const path = join(root, "phone/index.json");
  const index = readJson(path);
  index.contacts.push({ ...index.contacts[0], callable: false });
  writeJson(path, index);
  const itemsPath = join(root, "items.json");
  const items = readJson(itemsPath);
  items[0].capabilities = { communicator: { contacts: index.contacts, history: true } };
  writeJson(itemsPath, items);
  const story = await StoryRepository.open(root);
  await expect(story.loadPhoneIndex()).rejects.toThrow("DUPLICATE_CONTACT_ID");
  await expect(story.loadItems()).rejects.toThrow("DUPLICATE_CONTACT_ID");
  expect((await validateStory(root)).filter(({ code, path }) =>
    code === "DUPLICATE_ID" && path.includes("contacts"))).toHaveLength(2);
});

test("disabled phone capability needs no index", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-phone-disabled-"));
  cpSync("stories/fixture", root, { recursive: true });
  const manifestPath = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.capabilities.phone = { enabled: false };
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const story = await StoryRepository.open(root);
  expect(story.manifest.capabilities.phone).toEqual({ enabled: false });
  await expect(story.loadPhoneIndex()).rejects.toThrow("PHONE_DISABLED");
  expect(story.readTrace().some((path) => path.startsWith("phone/"))).toBe(false);
});

test("the runtime manifest boundary requires every story to enable maps", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-map-required-"));
  cpSync("stories/fixture", root, { recursive: true });
  const manifestPath = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.capabilities.map = false;
  writeFileSync(manifestPath, JSON.stringify(manifest));

  await expect(StoryRepository.open(root)).rejects.toThrow();
});

test("a location chunk must match its compact map index when loaded", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-map-mismatch-"));
  cpSync("stories/fixture", root, { recursive: true });
  const locationPath = join(root, "world/village_gate.json");
  const location = JSON.parse(readFileSync(locationPath, "utf8"));
  location.exits = [];
  writeFileSync(locationPath, JSON.stringify(location));
  const story = await StoryRepository.open(root);

  await expect(story.loadLocation("village_gate")).rejects.toThrow(
    "LOCATION_INDEX_MISMATCH",
  );
  expect(story.readTrace()).not.toContain("world/ancestral_hall.json");
});

test("an indexed production JSON chunk cannot enter a checkpoints directory", async () => {
  const root = copyFixture("indexed-checkpoint");
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  cpSync(
    join(root, "characters/chief.json"),
    join(root, "checkpoints/chief.json"),
  );
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters.find(({ id }: { id: string }) => id === "chief").file =
    "checkpoints/chief.json";
  writeJson(indexPath, index);
  const story = await StoryRepository.open(root);

  const error = await story.loadCharacter("chief").then(
    () => undefined,
    (reason) => reason,
  );
  expect(error).toMatchObject({ code: "INVALID_STORY_PATH" });
  expect(story.readTrace()).not.toContain("checkpoints/chief.json");
});

test("an indexed production JSON symlink cannot resolve into checkpoints", async () => {
  const root = copyFixture("indexed-checkpoint-symlink");
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  cpSync(
    join(root, "characters/chief.json"),
    join(root, "checkpoints/chief.json"),
  );
  symlinkSync(
    "../checkpoints/chief.json",
    join(root, "characters/checkpoint-link.json"),
  );
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters.find(({ id }: { id: string }) => id === "chief").file =
    "characters/checkpoint-link.json";
  writeJson(indexPath, index);
  const story = await StoryRepository.open(root);

  const error = await story.loadCharacter("chief").then(
    () => undefined,
    (reason) => reason,
  );
  expect(error).toMatchObject({ code: "INVALID_STORY_PATH" });
  expect(story.readTrace()).not.toContain("characters/checkpoint-link.json");
});

test("an indexed production JSON symlink cannot lexically enter checkpoints", async () => {
  const root = copyFixture("lexical-checkpoint-symlink");
  mkdirSync(join(root, "checkpoints"), { recursive: true });
  symlinkSync(
    "../characters/chief.json",
    join(root, "checkpoints/chief-link.json"),
  );
  const indexPath = join(root, "characters/index.json");
  const index = readJson(indexPath);
  index.characters.find(({ id }: { id: string }) => id === "chief").file =
    "checkpoints/chief-link.json";
  writeJson(indexPath, index);
  const story = await StoryRepository.open(root);

  const error = await story.loadCharacter("chief").then(
    () => undefined,
    (reason) => reason,
  );
  expect(error).toMatchObject({ code: "INVALID_STORY_PATH" });
  expect(story.readTrace()).not.toContain("checkpoints/chief-link.json");
});

for (const mismatch of [
  {
    name: "character ID",
    mutate(root: string) {
      const path = join(root, "characters/chief.json");
      const chunk = readJson(path);
      chunk.id = "impostor";
      writeJson(path, chunk);
    },
    load(story: StoryRepository) {
      return story.loadCharacter("chief");
    },
    loaded(story: StoryRepository) {
      return story.loadedCharacter("chief");
    },
    code: "CHARACTER_INDEX_MISMATCH",
  },
  {
    name: "character mode",
    mutate(root: string) {
      const path = join(root, "characters/index.json");
      const index = readJson(path);
      index.characters.find(({ id }: { id: string }) => id === "chief").mode = "scripted";
      writeJson(path, index);
    },
    load(story: StoryRepository) {
      return story.loadCharacter("chief");
    },
    loaded(story: StoryRepository) {
      return story.loadedCharacter("chief");
    },
    code: "CHARACTER_INDEX_MISMATCH",
  },
  {
    name: "character initial location",
    mutate(root: string) {
      const path = join(root, "characters/chief.json");
      const chunk = readJson(path);
      chunk.initialLocationId = "ancestral_hall";
      writeJson(path, chunk);
    },
    load(story: StoryRepository) {
      return story.loadCharacter("chief");
    },
    loaded(story: StoryRepository) {
      return story.loadedCharacter("chief");
    },
    code: "CHARACTER_INDEX_MISMATCH",
  },
  {
    name: "event ID",
    mutate(root: string) {
      const path = join(root, "story/events/power_cut_escape.json");
      const chunk = readJson(path);
      chunk.id = "impostor";
      writeJson(path, chunk);
    },
    load(story: StoryRepository) {
      return story.loadEvent("power_cut_escape");
    },
    loaded(story: StoryRepository) {
      return story.loadedEvent("power_cut_escape");
    },
    code: "EVENT_INDEX_MISMATCH",
  },
  {
    name: "event actors",
    mutate(root: string) {
      const path = join(root, "story/events/power_cut_escape.json");
      const chunk = readJson(path);
      chunk.actorIds = [];
      writeJson(path, chunk);
    },
    load(story: StoryRepository) {
      return story.loadEvent("power_cut_escape");
    },
    loaded(story: StoryRepository) {
      return story.loadedEvent("power_cut_escape");
    },
    code: "EVENT_INDEX_MISMATCH",
  },
  {
    name: "beat ID",
    mutate(root: string) {
      const path = join(root, "story/beats/opening.json");
      const chunk = readJson(path);
      chunk.id = "impostor";
      writeJson(path, chunk);
    },
    load(story: StoryRepository) {
      return story.loadBeat("opening");
    },
    loaded(story: StoryRepository) {
      return story.loadedBeat("opening");
    },
    code: "BEAT_INDEX_MISMATCH",
  },
  {
    name: "phone page ID",
    mutate(root: string) {
      const path = join(root, "phone/pages/missing_person.json");
      const chunk = readJson(path);
      chunk.id = "impostor";
      writeJson(path, chunk);
    },
    load(story: StoryRepository) {
      return story.loadPhonePage("missing_person");
    },
    code: "PHONE_PAGE_INDEX_MISMATCH",
  },
] as const) {
  test(`lazy loading rejects a mismatched ${mismatch.name}`, async () => {
    const root = copyFixture(`lazy-${mismatch.name.replaceAll(" ", "-")}`);
    mismatch.mutate(root);
    const story = await StoryRepository.open(root);
    await expect(mismatch.load(story)).rejects.toThrow(mismatch.code);
    if (typeof mismatch.loaded === "function") {
      expect(mismatch.loaded(story)).toBeUndefined();
    }
  });
}

test("lazy item loading requires exact manifest and definition holders", async () => {
  const root = copyFixture("lazy-item-holder");
  const path = join(root, "items.json");
  const items = readJson(path);
  items[0].initialHolder.id = "village_gate";
  writeJson(path, items);
  const story = await StoryRepository.open(root);

  await expect(story.loadItems()).rejects.toThrow("INITIAL_ITEM_HOLDER_MISMATCH");
  expect(story.loadedItems()).toBeUndefined();
});

test("release-valid exact Unicode item holders load in reverse author order", async () => {
  const root = copyFixture("unicode-item-holders");
  const composed = "é";
  const decomposed = "e\u0301";
  const holder = { type: "location", id: "ancestral_hall" };

  const manifestPath = join(root, "manifest.json");
  const manifest = readJson(manifestPath);
  manifest.initialItemHolders.push(
    { itemId: composed, holder },
    { itemId: decomposed, holder },
  );
  writeJson(manifestPath, manifest);

  const itemsPath = join(root, "items.json");
  const items = readJson(itemsPath);
  items.push(
    {
      id: decomposed,
      name: "分解字符物品",
      description: "使用分解字符编码的物品。",
      initialHolder: holder,
      actions: ["inspect"],
      useOutcomes: [],
    },
    {
      id: composed,
      name: "组合字符物品",
      description: "使用组合字符编码的物品。",
      initialHolder: holder,
      actions: ["inspect"],
      useOutcomes: [],
    },
  );
  writeJson(itemsPath, items);

  const locationPath = join(root, "world/ancestral_hall.json");
  const location = readJson(locationPath);
  location.itemIds.push(composed, decomposed);
  writeJson(locationPath, location);

  expect(await validateStory(root)).toEqual([]);
  await expect(StoryRepository.open(root).then((story) => story.loadItems())).resolves.toEqual(
    items,
  );
});

test("lazy location loading requires the exact initial location item list", async () => {
  const root = copyFixture("lazy-location-items");
  const path = join(root, "world/ancestral_hall.json");
  const validLocation = readFileSync(path, "utf8");
  const location = readJson(path);
  location.itemIds = ["rope"];
  writeJson(path, location);
  const story = await StoryRepository.open(root);

  const failures = await Promise.allSettled([
    story.loadLocation("ancestral_hall"),
    story.loadLocation("ancestral_hall"),
  ]);
  expect(failures.map(({ status }) => status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(story.loadedLocation("ancestral_hall")).toBeUndefined();

  writeFileSync(path, validLocation);
  await expect(story.loadLocation("ancestral_hall")).resolves.toMatchObject({
    id: "ancestral_hall",
  });
  expect(story.loadedLocation("ancestral_hall")).toMatchObject({
    id: "ancestral_hall",
  });
});

test("items and allowlisted assets load lazily through the repository", async () => {
  const story = await StoryRepository.open("stories/fixture");
  expect(story.readTrace().some((path) => path === "items.json")).toBe(false);
  expect(story.readTrace().some((path) => path.startsWith("assets/"))).toBe(false);

  expect((await story.loadItems()).map(({ id }) => id)).toEqual([
    "rope",
    "evidence",
  ]);
  expect(
    (await story.loadItems()).find(({ id }) => id === "rope")?.useOutcomes,
  ).toHaveLength(3);
  expect(
    await (await story.loadAsset("assets/village-gate.svg")).text(),
  ).toContain("<svg");
  await story.loadItems();
  expect(story.readTrace().filter((path) => path === "items.json")).toHaveLength(1);

  await expect(story.loadAsset("../manifest.json")).rejects.toThrow("INVALID_ASSET_PATH");
  await expect(story.loadAsset("assets/unlisted.svg")).rejects.toThrow("UNKNOWN_ASSET");
});

test("an allowlisted asset cannot resolve through an external assets directory", async () => {
  const root = copyFixture("external-assets");
  const externalAssets = join(
    mkdtempSync(join(tmpdir(), "ghost-external-assets-")),
    "assets",
  );
  cpSync(join(root, "assets"), externalAssets, { recursive: true });
  rmSync(join(root, "assets"), { recursive: true });
  symlinkSync(externalAssets, join(root, "assets"), "dir");
  const story = await StoryRepository.open(root);

  await expect(
    story.loadAsset("assets/village-gate.svg"),
  ).rejects.toThrow("INVALID_ASSET_PATH");
});

test("a cached asset is revalidated after its assets directory is retargeted", async () => {
  const root = copyFixture("retargeted-cached-assets");
  const externalAssets = join(
    mkdtempSync(join(tmpdir(), "ghost-retargeted-assets-")),
    "assets",
  );
  cpSync(join(root, "assets"), externalAssets, { recursive: true });
  const story = await StoryRepository.open(root);
  await (await story.loadAsset("assets/village-gate.svg")).text();

  rmSync(join(root, "assets"), { recursive: true });
  symlinkSync(externalAssets, join(root, "assets"), "dir");

  await expect(
    story.loadAsset("assets/village-gate.svg"),
  ).rejects.toThrow("INVALID_ASSET_PATH");
});

test("a validated asset blob keeps its bytes after the assets directory is retargeted", async () => {
  const root = copyFixture("frozen-asset-blob");
  const externalAssets = join(
    mkdtempSync(join(tmpdir(), "ghost-frozen-asset-")),
    "assets",
  );
  cpSync(join(root, "assets"), externalAssets, { recursive: true });
  writeFileSync(
    join(externalAssets, "village-gate.svg"),
    "<svg>external-after-validation</svg>",
  );
  const story = await StoryRepository.open(root);
  const asset = await story.loadAsset("assets/village-gate.svg");

  rmSync(join(root, "assets"), { recursive: true });
  symlinkSync(externalAssets, join(root, "assets"), "dir");

  const text = await asset.text();
  expect(text).toContain("雾村村口");
  expect(text).not.toContain("external-after-validation");
});

test("event actor IDs must be unique in both indexes and lazy chunks", async () => {
  const indexRoot = copyFixture("duplicate-index-actors");
  const indexPath = join(indexRoot, "story/index.json");
  const index = readJson(indexPath);
  index.events[0].actorIds = ["chief", "chief"];
  writeJson(indexPath, index);
  await expect(StoryRepository.open(indexRoot)).rejects.toThrow(
    "DUPLICATE_EVENT_ACTOR",
  );

  const chunkRoot = copyFixture("duplicate-chunk-actors");
  const chunkPath = join(
    chunkRoot,
    "story/events/power_cut_escape.json",
  );
  const chunk = readJson(chunkPath);
  chunk.actorIds = ["chief", "chief"];
  writeJson(chunkPath, chunk);
  const story = await StoryRepository.open(chunkRoot);
  await expect(story.loadEvent("power_cut_escape")).rejects.toThrow(
    "DUPLICATE_EVENT_ACTOR",
  );
});

test("lazy event loading rejects a moved character omitted from actor IDs", async () => {
  const root = copyFixture("missing-moved-actor");
  const chunkPath = join(root, "story/events/mist_bell.json");
  const chunk = readJson(chunkPath);
  chunk.effects = [
    {
      type: "move_character",
      characterId: "chief",
      locationId: "ancestral_hall",
    },
  ];
  writeJson(chunkPath, chunk);
  const story = await StoryRepository.open(root);

  await expect(story.loadEvent("mist_bell")).rejects.toThrow(
    "movement target must be an event actor",
  );
});

test("a rejected shared read is removed so the corrected file can be retried", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-story-retry-"));
  cpSync("stories/fixture", root, { recursive: true });
  const characterPath = join(root, "characters/chief.json");
  const validCharacter = readFileSync(characterPath, "utf8");
  writeFileSync(characterPath, "{");
  const story = await StoryRepository.open(root);

  const failures = await Promise.allSettled([
    story.loadCharacter("chief"),
    story.loadCharacter("chief"),
  ]);
  expect(failures.map(({ status }) => status)).toEqual(["rejected", "rejected"]);

  writeFileSync(characterPath, validCharacter);
  await expect(story.loadCharacter("chief")).resolves.toMatchObject({ id: "chief" });
  expect(story.readTrace().filter((path) => path === "characters/chief.json")).toHaveLength(1);
});
