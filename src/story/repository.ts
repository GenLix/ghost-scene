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

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const ASSET_RESOURCE = Symbol("asset-resource");

function checkUniqueIds(entries: { id: string }[], code: string): void {
  const seen = new Set<string>();
  for (const { id } of entries) {
    if (seen.has(id)) throw new Error(`${code}: ${id}`);
    seen.add(id);
  }
}

export class StoryRepository {
  private readonly cache = new Map<string, unknown>();
  private readonly cacheSchemas = new Map<string, unknown>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly inflightAuthorityKeys = new Map<string, string | undefined>();
  private readonly inflightSchemas = new Map<string, unknown>();
  private readonly validatedAuthorities = new Set<string>();
  private readonly readCapture = new AsyncLocalStorage<Array<{ order: number; path: string }>>();
  private readonly reads: Array<{ order: number; path: string }> = [];
  private nextReadOrder = 0;
  private checkedPageIds = false;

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
    const story = new StoryRepository(await realpath(resolve(root)));
    await story.read("manifest.json", ManifestSchema);
    await story.read("world/index.json", WorldIndexSchema);
    await story.read("characters/index.json", CharacterIndexSchema);
    await story.read("story/index.json", StoryIndexSchema);
    if (
      story.storyIndex.events.some(
        ({ actorIds }) => new Set(actorIds).size !== actorIds.length,
      )
    ) {
      throw new Error("DUPLICATE_EVENT_ACTOR");
    }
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
    const initialItemIds = this.manifest.initialItemHolders
      .filter(
        ({ holder }) => holder.type === "location" && holder.id === entry.id,
      )
      .map(({ itemId }) => itemId)
      .sort();
    return this.read(entry.file, LocationSchema, {
      authority: `location:${entry.id}`,
      check: (location) => {
        if (
          location.id !== entry.id ||
          location.name !== entry.name ||
          !isDeepStrictEqual(
            [...location.exits].sort(),
            [...entry.exits].sort(),
          ) ||
          !isDeepStrictEqual(
            [...location.itemIds].sort(),
            initialItemIds,
          )
        ) {
          throw new Error(`LOCATION_INDEX_MISMATCH: ${id}`);
        }
      },
    });
  }

  async loadCharacter(id: string): Promise<CharacterDefinition> {
    const entry = this.find(this.characterIndex.characters, id, "character");
    return this.read(entry.file, CharacterSchema, {
      authority: `character:${entry.id}`,
      check: (character) => {
        if (
          character.id !== entry.id ||
          (character.mode ?? "ai") !== (entry.mode ?? "ai") ||
          character.initialLocationId !== entry.initialLocationId
        ) {
          throw new Error(`CHARACTER_INDEX_MISMATCH: ${id}`);
        }
      },
    });
  }

  async loadBeat(id: string): Promise<BeatDefinition> {
    const entry = this.find(this.storyIndex.beats, id, "beat");
    return this.read(entry.file, BeatSchema, {
      authority: `beat:${entry.id}`,
      check: (beat) => {
        if (beat.id !== entry.id) throw new Error(`BEAT_INDEX_MISMATCH: ${id}`);
      },
    });
  }

  async loadEvent(id: string): Promise<EventDefinition> {
    const entry = this.find(this.storyIndex.events, id, "event");
    return this.read(entry.file, EventSchema, {
      authority: `event:${entry.id}`,
      check: (event) => {
        if (new Set(event.actorIds).size !== event.actorIds.length) {
          throw new Error(`DUPLICATE_EVENT_ACTOR: ${id}`);
        }
        if (
          event.id !== entry.id ||
          !isDeepStrictEqual(event.actorIds, entry.actorIds)
        ) {
          throw new Error(`EVENT_INDEX_MISMATCH: ${id}`);
        }
      },
    });
  }

  async loadItems(): Promise<ItemDefinition[]> {
    const expected = this.manifest.initialItemHolders
      .map(({ itemId, holder }) => ({ itemId, holder }))
      .sort((left, right) => compareCodeUnits(left.itemId, right.itemId));
    return this.read(this.manifest.itemsFile, ItemsSchema, {
      authority: "items",
      check: (items) => {
        const actual = items
          .map(({ id: itemId, initialHolder: holder }) => ({ itemId, holder }))
          .sort((left, right) => compareCodeUnits(left.itemId, right.itemId));
        if (!isDeepStrictEqual(actual, expected)) {
          throw new Error("INITIAL_ITEM_HOLDER_MISMATCH");
        }
        for (const item of items) {
          checkUniqueIds(item.capabilities?.communicator?.contacts ?? [], "DUPLICATE_CONTACT_ID");
        }
        checkUniqueIds(
          items.flatMap((item) => item.capabilities?.archive?.pages ?? []),
          "DUPLICATE_PAGE_ID",
        );
      },
    });
  }

  async loadPhoneIndex(): Promise<PhoneIndex> {
    if (!this.manifest.capabilities.phone?.enabled) throw new Error("PHONE_DISABLED");
    return this.read(this.manifest.capabilities.phone.index, PhoneIndexSchema, {
      authority: "phone-index",
      check: (index) => {
        checkUniqueIds(index.contacts, "DUPLICATE_CONTACT_ID");
        checkUniqueIds(index.pages, "DUPLICATE_PAGE_ID");
      },
    });
  }

  // Discoveries persist a bare page ID. Check both catalogues before recording
  // a match or opening an existing save, without loading any page bodies.
  async checkPageIds(): Promise<void> {
    if (this.checkedPageIds || !this.manifest.capabilities.phone?.enabled ||
      this.manifest.initialItemHolders.length === 0) return;
    const [index, items] = await Promise.all([this.loadPhoneIndex(), this.loadItems()]);
    checkUniqueIds([
      ...index.pages,
      ...items.flatMap((item) => item.capabilities?.archive?.pages ?? []),
    ], "DUPLICATE_PAGE_ID");
    this.checkedPageIds = true;
  }

  async loadPhonePage(id: string): Promise<PhonePage> {
    const index = await this.loadPhoneIndex();
    const entry = this.find(index.pages, id, "phone page");
    await this.checkPageIds();
    return this.read(entry.file, PhonePageSchema, {
      authority: `phone-page:${entry.id}`,
      check: (page) => {
        if (page.id !== entry.id) {
          throw new Error(`PHONE_PAGE_INDEX_MISMATCH: ${id}`);
        }
      },
    });
  }

  async loadItemArchivePage(itemId: string, pageId: string): Promise<PhonePage> {
    const items = await this.loadItems();
    const item = this.find(items, itemId, "item");
    const archive = item.capabilities?.archive;
    if (!archive) throw new Error("ITEM_ARCHIVE_UNAVAILABLE");
    const entry = this.find(archive.pages, pageId, "archive page");
    await this.checkPageIds();
    return this.read(entry.file, PhonePageSchema, {
      authority: `archive-page:${itemId}:${entry.id}`,
      check: (page) => {
        if (page.id !== entry.id) {
          throw new Error(`ARCHIVE_PAGE_INDEX_MISMATCH: ${pageId}`);
        }
      },
    });
  }

  loadedPhoneIndex(): PhoneIndex | undefined {
    if (!this.manifest.capabilities.phone?.enabled) return undefined;
    return this.loadedAuthority(
      this.manifest.capabilities.phone.index,
      PhoneIndexSchema,
      "phone-index",
    );
  }

  loadedItemArchivePageIds(): Set<string> {
    const items = this.loadedItems();
    if (!items) return new Set();
    return new Set(
      items.flatMap((item) => item.capabilities?.archive?.pages.map(({ id }) => id) ?? []),
    );
  }

  loadedLocation(id: string): LocationDefinition | undefined {
    const entry = this.worldIndex.locations.find(
      (candidate) => candidate.id === id,
    );
    return entry
      ? this.loadedAuthority<LocationDefinition>(
          entry.file,
          LocationSchema,
          `location:${entry.id}`,
        )
      : undefined;
  }

  loadedItems(): ItemDefinition[] | undefined {
    return this.loadedAuthority<ItemDefinition[]>(
      this.manifest.itemsFile,
      ItemsSchema,
      "items",
    );
  }

  loadedCharacter(id: string): CharacterDefinition | undefined {
    const entry = this.characterIndex.characters.find(
      (candidate) => candidate.id === id,
    );
    return entry
      ? this.loadedAuthority<CharacterDefinition>(
          entry.file,
          CharacterSchema,
          `character:${entry.id}`,
        )
      : undefined;
  }

  loadedBeat(id: string): BeatDefinition | undefined {
    const entry = this.storyIndex.beats.find((candidate) => candidate.id === id);
    return entry
      ? this.loadedAuthority<BeatDefinition>(
          entry.file,
          BeatSchema,
          `beat:${entry.id}`,
        )
      : undefined;
  }

  loadedEvent(id: string): EventDefinition | undefined {
    const entry = this.storyIndex.events.find((candidate) => candidate.id === id);
    return entry
      ? this.loadedAuthority<EventDefinition>(
          entry.file,
          EventSchema,
          `event:${entry.id}`,
        )
      : undefined;
  }

  async loadAsset(path: string): Promise<Blob> {
    const root = this.root;
    const assetsRoot = resolve(root, "assets");
    const absolute = resolve(root, path);
    if (relative(root, absolute) !== path || !absolute.startsWith(`${assetsRoot}${sep}`)) {
      throw new Error(`INVALID_ASSET_PATH: ${path}`);
    }
    if (!this.manifest.assets.includes(path)) throw new Error(`UNKNOWN_ASSET: ${path}`);
    const resolveValidatedAsset = async (): Promise<string> => {
      const resolvedAssetsRoot = await realpath(assetsRoot);
      const resolvedAsset = await realpath(absolute);
      if (
        !resolvedAssetsRoot.startsWith(`${root}${sep}`) ||
        !resolvedAsset.startsWith(`${root}${sep}`) ||
        !resolvedAsset.startsWith(`${resolvedAssetsRoot}${sep}`)
      ) {
        throw new Error(`INVALID_ASSET_PATH: ${path}`);
      }
      return resolvedAsset;
    };
    const cached = this.cache.get(path);
    if (cached) {
      if (this.cacheSchemas.get(path) !== ASSET_RESOURCE) {
        throw new Error(`STORY_RESOURCE_TYPE_MISMATCH: ${path}`);
      }
      await resolveValidatedAsset();
      return cached as Blob;
    }
    const pending = this.inflight.get(path);
    if (pending) {
      if (this.inflightSchemas.get(path) !== ASSET_RESOURCE) {
        throw new Error(`STORY_RESOURCE_TYPE_MISMATCH: ${path}`);
      }
      return pending as Promise<Blob>;
    }

    const entry = { order: this.nextReadOrder++, path };
    const captured = this.readCapture.getStore();
    const read = resolveValidatedAsset()
      .then(async (resolvedAsset) => {
        const source = Bun.file(resolvedAsset);
        const file = new Blob([await source.arrayBuffer()], { type: source.type });
        this.cache.set(path, file);
        this.cacheSchemas.set(path, ASSET_RESOURCE);
        this.reads.push(entry);
        captured?.push(entry);
        return file;
      })
      .finally(() => {
        this.inflight.delete(path);
        this.inflightAuthorityKeys.delete(path);
        this.inflightSchemas.delete(path);
      });
    this.inflight.set(path, read);
    this.inflightAuthorityKeys.set(path, undefined);
    this.inflightSchemas.set(path, ASSET_RESOURCE);
    return read;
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

  private loaded<T>(relative: string, schema: z.ZodType<T>): T | undefined {
    return this.cacheSchemas.get(relative) === schema
      ? (this.cache.get(relative) as T | undefined)
      : undefined;
  }

  private loadedAuthority<T>(
    relative: string,
    schema: z.ZodType<T>,
    authority: string,
  ): T | undefined {
    return this.validatedAuthorities.has(`${relative}\0${authority}`)
      ? this.loaded(relative, schema)
      : undefined;
  }

  private async read<T>(
    relative: string,
    schema: z.ZodType<T>,
    validation?: {
      authority: string;
      check: (value: T) => void;
    },
  ): Promise<T> {
    const authorityKey = validation
      ? `${relative}\0${validation.authority}`
      : undefined;
    const accept = (parsed: T): T => {
      if (
        validation === undefined ||
        authorityKey === undefined ||
        this.validatedAuthorities.has(authorityKey)
      ) {
        return parsed;
      }
      try {
        validation.check(parsed);
      } catch (error) {
        if (this.cache.get(relative) === parsed) {
          this.cache.delete(relative);
          if (this.cacheSchemas.get(relative) === schema) {
            this.cacheSchemas.delete(relative);
          }
          const prefix = `${relative}\0`;
          for (const key of this.validatedAuthorities) {
            if (key.startsWith(prefix)) this.validatedAuthorities.delete(key);
          }
        }
        throw error;
      }
      this.validatedAuthorities.add(authorityKey);
      return parsed;
    };
    const cached = this.cache.get(relative);
    if (cached) {
      if (this.cacheSchemas.get(relative) !== schema) {
        throw new Error(`STORY_RESOURCE_TYPE_MISMATCH: ${relative}`);
      }
      return accept(cached as T);
    }
    const pending = this.inflight.get(relative);
    if (pending) {
      if (this.inflightSchemas.get(relative) !== schema) {
        throw new Error(`STORY_RESOURCE_TYPE_MISMATCH: ${relative}`);
      }
      return this.inflightAuthorityKeys.get(relative) === authorityKey
        ? (pending as Promise<T>)
        : (pending as Promise<T>).then(accept);
    }

    const entry = { order: this.nextReadOrder++, path: relative };
    const captured = this.readCapture.getStore();
    const read = readStoryJson(this.root, relative, schema)
      .then((parsed) => {
        const accepted = accept(parsed);
        this.cache.set(relative, accepted);
        this.cacheSchemas.set(relative, schema);
        this.reads.push(entry);
        captured?.push(entry);
        return accepted;
      })
      .finally(() => {
        this.inflight.delete(relative);
        this.inflightAuthorityKeys.delete(relative);
        this.inflightSchemas.delete(relative);
      });
    this.inflight.set(relative, read);
    this.inflightAuthorityKeys.set(relative, authorityKey);
    this.inflightSchemas.set(relative, schema);
    return read;
  }

  private paths(entries: Array<{ order: number; path: string }>): string[] {
    return [...entries].sort((left, right) => left.order - right.order).map(({ path }) => path);
  }
}
