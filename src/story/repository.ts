import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

import type { z } from "zod";

import {
  BeatSchema,
  CharacterIndexSchema,
  CharacterSchema,
  EventSchema,
  ItemsSchema,
  LocationSchema,
  ManifestSchema,
  PhoneIndexSchema,
  PhonePageSchema,
  StoryIndexSchema,
  WorldIndexSchema,
  type BeatDefinition,
  type CharacterDefinition,
  type CharacterIndex,
  type EventDefinition,
  type ItemDefinition,
  type LocationDefinition,
  type Manifest,
  type PhoneIndex,
  type PhonePage,
  type StoryIndex,
  type WorldIndex,
} from "./schema";
import { readStoryJson } from "./read";

export class StoryRepository {
  private readonly cache = new Map<string, unknown>();
  private readonly reads: string[] = [];

  private constructor(private readonly root: string) {}

  get manifest(): Manifest {
    return this.index("manifest.json");
  }

  get worldIndex(): WorldIndex {
    return this.index("world/index.json");
  }

  get characterIndex(): CharacterIndex {
    return this.index("characters/index.json");
  }

  get storyIndex(): StoryIndex {
    return this.index("story/index.json");
  }

  static async open(root: string): Promise<StoryRepository> {
    const story = new StoryRepository(root);
    await story.read("manifest.json", ManifestSchema);
    await story.read("world/index.json", WorldIndexSchema);
    await story.read("characters/index.json", CharacterIndexSchema);
    await story.read("story/index.json", StoryIndexSchema);
    return story;
  }

  readTrace(): string[] {
    return [...this.reads];
  }

  loadLocation(id: string): Promise<LocationDefinition> {
    return this.read(this.find(this.worldIndex.locations, id, "location").file, LocationSchema);
  }

  loadCharacter(id: string): Promise<CharacterDefinition> {
    return this.read(this.find(this.characterIndex.characters, id, "character").file, CharacterSchema);
  }

  loadBeat(id: string): Promise<BeatDefinition> {
    return this.read(this.find(this.storyIndex.beats, id, "beat").file, BeatSchema);
  }

  loadEvent(id: string): Promise<EventDefinition> {
    return this.read(this.find(this.storyIndex.events, id, "event").file, EventSchema);
  }

  loadItems(): Promise<ItemDefinition[]> {
    return this.read(this.manifest.itemsFile, ItemsSchema);
  }

  async loadPhoneIndex(): Promise<PhoneIndex> {
    if (!this.manifest.capabilities.phone.enabled) throw new Error("PHONE_DISABLED");
    return this.read(this.manifest.capabilities.phone.index, PhoneIndexSchema);
  }

  async loadPhonePage(id: string): Promise<PhonePage> {
    const index = await this.loadPhoneIndex();
    return this.read(this.find(index.pages, id, "phone page").file, PhonePageSchema);
  }

  async loadAsset(path: string): Promise<Blob> {
    const root = resolve(this.root);
    const assetsRoot = resolve(root, "assets");
    const absolute = resolve(root, path);
    if (relative(root, absolute) !== path || !absolute.startsWith(`${assetsRoot}${sep}`)) {
      throw new Error(`INVALID_ASSET_PATH: ${path}`);
    }
    if (!this.manifest.assets.includes(path)) throw new Error(`UNKNOWN_ASSET: ${path}`);
    const cached = this.cache.get(path);
    if (cached) return cached as Blob;
    const resolvedAssetsRoot = await realpath(assetsRoot);
    const resolvedAsset = await realpath(absolute);
    if (!resolvedAsset.startsWith(`${resolvedAssetsRoot}${sep}`)) {
      throw new Error(`INVALID_ASSET_PATH: ${path}`);
    }
    const file = Bun.file(resolvedAsset);
    this.cache.set(path, file);
    this.reads.push(path);
    return file;
  }

  private find<T extends { id: string }>(entries: T[], id: string, kind: string): T {
    const entry = entries.find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`UNKNOWN_${kind.toUpperCase().replaceAll(" ", "_")}: ${id}`);
    return entry;
  }

  private index<T>(relative: string): T {
    const value = this.cache.get(relative);
    if (!value) throw new Error(`STORY_INDEX_NOT_LOADED: ${relative}`);
    return value as T;
  }

  private async read<T>(relative: string, schema: z.ZodType<T>): Promise<T> {
    const cached = this.cache.get(relative);
    if (cached) return cached as T;
    const parsed = await readStoryJson(this.root, relative, schema);
    this.cache.set(relative, parsed);
    this.reads.push(relative);
    return parsed;
  }
}
