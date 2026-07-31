import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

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
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly readCapture = new AsyncLocalStorage<Array<{ order: number; path: string }>>();
  private readonly reads: Array<{ order: number; path: string }> = [];
  private nextReadOrder = 0;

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
    return this.paths(this.reads);
  }

  async captureReads<T>(
    operation: () => Promise<T>,
  ): Promise<{ value: T; reads: string[] }> {
    const parent = this.readCapture.getStore();
    const captured: Array<{ order: number; path: string }> = [];
    try {
      const value = await this.readCapture.run(captured, operation);
      return { value, reads: this.paths(captured) };
    } finally {
      parent?.push(...captured);
    }
  }

  async loadLocation(id: string): Promise<LocationDefinition> {
    const entry = this.find(this.worldIndex.locations, id, "location");
    const location = await this.read(entry.file, LocationSchema);
    if (
      location.id !== entry.id ||
      location.name !== entry.name ||
      !isDeepStrictEqual(
        [...location.exits].sort(),
        [...entry.exits].sort(),
      )
    ) {
      throw new Error(`LOCATION_INDEX_MISMATCH: ${id}`);
    }
    return location;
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

  loadedPhoneIndex(): PhoneIndex | undefined {
    if (!this.manifest.capabilities.phone.enabled) return undefined;
    return this.cache.get(this.manifest.capabilities.phone.index) as
      | PhoneIndex
      | undefined;
  }

  loadedCharacter(id: string): CharacterDefinition | undefined {
    const entry = this.characterIndex.characters.find(
      (candidate) => candidate.id === id,
    );
    return entry
      ? (this.cache.get(entry.file) as CharacterDefinition | undefined)
      : undefined;
  }

  loadedBeat(id: string): BeatDefinition | undefined {
    const entry = this.storyIndex.beats.find((candidate) => candidate.id === id);
    return entry ? (this.cache.get(entry.file) as BeatDefinition | undefined) : undefined;
  }

  loadedEvent(id: string): EventDefinition | undefined {
    const entry = this.storyIndex.events.find((candidate) => candidate.id === id);
    return entry ? (this.cache.get(entry.file) as EventDefinition | undefined) : undefined;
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
    const entry = { order: this.nextReadOrder++, path };
    this.reads.push(entry);
    this.readCapture.getStore()?.push(entry);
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
    const pending = this.inflight.get(relative);
    if (pending) return pending as Promise<T>;

    const entry = { order: this.nextReadOrder++, path: relative };
    const captured = this.readCapture.getStore();
    const read = readStoryJson(this.root, relative, schema)
      .then((parsed) => {
        this.cache.set(relative, parsed);
        this.reads.push(entry);
        captured?.push(entry);
        return parsed;
      })
      .finally(() => {
        this.inflight.delete(relative);
      });
    this.inflight.set(relative, read);
    return read;
  }

  private paths(entries: Array<{ order: number; path: string }>): string[] {
    return [...entries].sort((left, right) => left.order - right.order).map(({ path }) => path);
  }
}
