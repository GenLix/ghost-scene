import { stat } from "node:fs/promises";
import { relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { ZodError, type ZodType } from "zod";

import { readStoryJson, resolveStoryPath, StoryPathError } from "./read";
import { MAX_DIRECTOR_CANDIDATE_EVENTS } from "./limits";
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
  type Condition,
  type Effect,
  type EventDefinition,
  type ItemDefinition,
  type LocationDefinition,
  type Manifest,
  type PhoneIndex,
  type StoryIndex,
  type WorldIndex,
} from "./schema";

export interface Diagnostic {
  code: string;
  path: string;
  message: string;
}

type AddDiagnostic = (code: string, path: string, message: string) => void;
type RecordValue = Record<string, unknown>;
type Loaded<TEntry, TValue> = { entry: TEntry; index: number; value: TValue };

function record(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null ? (value as RecordValue) : undefined;
}

export async function validateStory(root: string): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const add: AddDiagnostic = (code, path, message) => {
    const key = `${code}\0${path}\0${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      diagnostics.push({ code, path, message });
    }
  };

  const [manifest, worldIndex, characterIndex, storyIndex] = await Promise.all([
    inspectManifest(root, add),
    inspect(root, "world/index.json", WorldIndexSchema, "INVALID_INDEX", "map index", add),
    inspect(
      root,
      "characters/index.json",
      CharacterIndexSchema,
      "INVALID_INDEX",
      "character index",
      add,
    ),
    inspect(root, "story/index.json", StoryIndexSchema, "INVALID_INDEX", "story index", add),
  ]);

  const locationEntries = worldIndex?.locations ?? [];
  const characterEntries = characterIndex?.characters ?? [];
  const beatEntries = storyIndex?.beats ?? [];
  const eventEntries = storyIndex?.events ?? [];
  const endings = storyIndex?.endings ?? [];

  validateDuplicateIds(locationEntries, "world/index.json#locations", "location", add);
  validateDuplicateIds(characterEntries, "characters/index.json#characters", "character", add);
  validateDuplicateIds(storyIndex?.phases ?? [], "story/index.json#phases", "phase", add);
  validateDuplicateIds(beatEntries, "story/index.json#beats", "beat", add);
  validateDuplicateIds(eventEntries, "story/index.json#events", "event", add);
  eventEntries.forEach((entry, index) =>
    validateDuplicateEventActors(
      entry.actorIds,
      `story/index.json#events/${index}/actorIds`,
      add,
    ),
  );
  validateDuplicateValues(
    storyIndex?.recoveryGoals.map(({ goalId }) => goalId) ?? [],
    "story/index.json#recoveryGoals",
    "goalId",
    "recovery goal",
    add,
  );
  validateDuplicateIds(endings, "story/index.json#endings", "ending", add);
  validateDirectorCandidateGroups(storyIndex, worldIndex, add);

  const locations = await inspectEntries(root, locationEntries, LocationSchema, "location", add);
  const characters = await inspectEntries(
    root,
    characterEntries,
    CharacterSchema,
    "character",
    add,
  );
  const beats = await inspectEntries(root, beatEntries, BeatSchema, "beat", add);
  const events = await inspectEntries(root, eventEntries, EventSchema, "event", add);

  const items =
    manifest === undefined
      ? []
      : ((await inspect(
          root,
          manifest.itemsFile,
          ItemsSchema,
          "INVALID_CHUNK",
          "items file",
          add,
        )) ?? []);
  validateDuplicateIds(items, `${manifest?.itemsFile ?? "items.json"}#items`, "item", add);

  const phoneIndex =
    manifest?.capabilities.phone?.enabled === true
      ? await inspect(
          root,
          manifest.capabilities.phone.index,
          PhoneIndexSchema,
          "INVALID_CHUNK",
          "phone index",
          add,
        )
      : undefined;
  const pageIds = new Set<string>();
  if (phoneIndex && manifest?.capabilities.phone?.enabled) {
    validateDuplicateIds(
      phoneIndex.pages,
      `${manifest.capabilities.phone.index}#pages`,
      "phone page",
      add,
      pageIds,
    );
    validateDuplicateIds(
      phoneIndex.contacts,
      `${manifest.capabilities.phone.index}#contacts`,
      "contact",
      add,
    );
    await inspectEntries(root, phoneIndex.pages, PhonePageSchema, "phone page", add);
  }

  const itemArchivePages = items.flatMap((item) => {
    const path = `${manifest?.itemsFile ?? "items.json"}#${item.id}/capabilities`;
    validateDuplicateIds(
      item.capabilities?.communicator?.contacts ?? [],
      `${path}/communicator/contacts`,
      "contact",
      add,
    );
    const pages = item.capabilities?.archive?.pages ?? [];
    if (pages.length > 0) {
      validateDuplicateIds(
        pages,
        `${path}/archive/pages`,
        "archive page",
        add,
        pageIds,
      );
    }
    return pages;
  });
  if (itemArchivePages.length > 0) {
    await inspectEntries(root, itemArchivePages, PhonePageSchema, "archive page", add);
  }

  if (manifest) {
    await validateResources(
      root,
      [
        "manifest.json",
        "world/index.json",
        "characters/index.json",
        "story/index.json",
        manifest.itemsFile,
        ...locationEntries.map(({ file }) => file),
        ...characterEntries.map(({ file }) => file),
        ...beatEntries.map(({ file }) => file),
        ...eventEntries.map(({ file }) => file),
        ...itemArchivePages.map(({ file }) => file),
        ...(manifest.capabilities.phone?.enabled
          ? [
              manifest.capabilities.phone.index,
              ...(phoneIndex?.pages.map(({ file }) => file) ?? []),
            ]
          : []),
        ...(storyIndex?.solutionFile ? [storyIndex.solutionFile] : []),
      ],
      manifest.assets,
      add,
    );
  }
  validateReferences({
    manifest,
    worldIndex,
    characterIndex,
    storyIndex,
    locations,
    characters,
    beats,
    events,
    items,
    phoneIndex,
    add,
  });

  return diagnostics.sort(compareDiagnostics);
}

async function inspectManifest(root: string, add: AddDiagnostic): Promise<Manifest | undefined> {
  let raw: unknown;
  try {
    raw = await readStoryJson(root, "manifest.json");
  } catch (error) {
    add("INVALID_STORY", "manifest.json", stableReadMessage(error, "manifest"));
    return undefined;
  }

  const rawRecord = record(raw);
  const capabilities = record(rawRecord?.capabilities);
  const phone = record(capabilities?.phone);
  let candidate = raw;
  if (phone?.enabled === false && "index" in phone) {
    add(
      "PHONE_DISABLED_REFERENCE",
      "manifest.json#capabilities/phone/index",
      "disabled phone capability must not reference an index",
    );
    const recoveredPhone = { ...phone };
    delete recoveredPhone.index;
    candidate = {
      ...rawRecord,
      capabilities: {
        ...capabilities,
        phone: recoveredPhone,
      },
    };
  }

  const parsed = ManifestSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  add("INVALID_STORY", "manifest.json", stableReadMessage(parsed.error, "manifest"));
  return undefined;
}

async function inspect<T>(
  root: string,
  path: string,
  schema: ZodType<T>,
  code: string,
  subject: string,
  add: AddDiagnostic,
): Promise<T | undefined> {
  try {
    return await readStoryJson(root, path, schema);
  } catch (error) {
    const diagnosticCode =
      path === "world/index.json" && filesystemCode(error) === "ENOENT"
        ? "MISSING_MAP_INDEX"
        : code;
    add(diagnosticCode, path, stableReadMessage(error, subject));
    return undefined;
  }
}

async function inspectEntries<TEntry extends { id: string; file: string }, TValue>(
  root: string,
  entries: TEntry[],
  schema: ZodType<TValue>,
  subject: string,
  add: AddDiagnostic,
): Promise<Array<Loaded<TEntry, TValue>>> {
  const loaded: Array<Loaded<TEntry, TValue>> = [];
  for (const [index, entry] of entries.entries()) {
    const value = await inspect(root, entry.file, schema, "INVALID_CHUNK", subject, add);
    if (value === undefined) continue;
    loaded.push({ entry, index, value });
    const valueRecord = record(value);
    if (valueRecord?.id !== entry.id) {
      add("ID_MISMATCH", entry.file, `expected ${subject} id ${entry.id}, found ${String(valueRecord?.id)}`);
    }
  }
  return loaded;
}

async function validateResources(
  root: string,
  jsonPaths: string[],
  assets: string[],
  add: AddDiagnostic,
): Promise<void> {
  const claims = new Map<
    string,
    { json: Set<string>; asset: Set<string> }
  >();
  const claim = (canonical: string, type: "json" | "asset", path: string) => {
    const entry = claims.get(canonical) ?? {
      json: new Set<string>(),
      asset: new Set<string>(),
    };
    entry[type].add(path);
    claims.set(canonical, entry);
  };
  for (const path of jsonPaths) {
    try {
      claim(await resolveStoryPath(root, path), "json", path);
    } catch {
      // The owning JSON inspection reports missing or invalid resources.
    }
  }

  let assetsRoot: string | undefined;
  try {
    assetsRoot = await resolveStoryPath(root, "assets");
  } catch {
    // Each allowlisted asset below receives its own stable diagnostic.
  }
  for (const asset of assets) {
    try {
      if (!asset.startsWith("assets/")) throw new StoryPathError(`invalid asset path: ${asset}`);
      const canonical = await resolveStoryPath(root, asset);
      const fromAssets = assetsRoot ? relative(assetsRoot, canonical) : "..";
      if (
        !assetsRoot ||
        fromAssets === "" ||
        fromAssets === ".." ||
        fromAssets.startsWith(`..${sep}`)
      ) {
        throw new StoryPathError(`invalid asset path: ${asset}`);
      }
      if (!(await stat(canonical)).isFile()) {
        add("INVALID_ASSET", asset, "asset must be a regular file");
        continue;
      }
      claim(canonical, "asset", asset);
    } catch (error) {
      if (filesystemCode(error) === "ENOENT") {
        add("MISSING_ASSET", asset, "asset does not exist");
      } else {
        add("INVALID_ASSET", asset, "asset path is invalid");
      }
    }
  }
  for (const { json, asset } of claims.values()) {
    if (json.size === 0 || asset.size === 0) continue;
    add(
      "RESOURCE_TYPE_CONFLICT",
      [...asset].sort(compareCodeUnits)[0]!,
      "resource is claimed as both JSON and asset",
    );
  }
}

function validateReferences(input: {
  manifest: Manifest | undefined;
  worldIndex: WorldIndex | undefined;
  characterIndex: CharacterIndex | undefined;
  storyIndex: StoryIndex | undefined;
  locations: Array<Loaded<WorldIndex["locations"][number], LocationDefinition>>;
  characters: Array<Loaded<CharacterIndex["characters"][number], CharacterDefinition>>;
  beats: Array<Loaded<StoryIndex["beats"][number], BeatDefinition>>;
  events: Array<Loaded<StoryIndex["events"][number], EventDefinition>>;
  items: ItemDefinition[];
  phoneIndex: PhoneIndex | undefined;
  add: AddDiagnostic;
}): void {
  const {
    manifest,
    worldIndex,
    characterIndex,
    storyIndex,
    locations,
    characters,
    beats,
    events,
    items,
    phoneIndex,
    add,
  } = input;
  const locationIds = new Set(worldIndex?.locations.map(({ id }) => id) ?? []);
  const characterIds = new Set(characterIndex?.characters.map(({ id }) => id) ?? []);
  const phaseIds = new Set(storyIndex?.phases.map(({ id }) => id) ?? []);
  const beatIds = new Set(storyIndex?.beats.map(({ id }) => id) ?? []);
  const eventIds = new Set(storyIndex?.events.map(({ id }) => id) ?? []);
  const endingIds = new Set(storyIndex?.endings.map(({ id }) => id) ?? []);
  const itemIds = new Set(items.map(({ id }) => id));
  const validateAsset = (asset: string | undefined, path: string): void => {
    if (manifest && asset && !manifest.assets.includes(asset)) {
      add("UNKNOWN_ASSET", path, `unknown asset ${asset}`);
    }
  };

  if (manifest) {
    if (characterIds.has(manifest.protagonist.id)) {
      add(
        "DUPLICATE_ID",
        "manifest.json#protagonist/id",
        `protagonist id ${manifest.protagonist.id} conflicts with an NPC id`,
      );
    }
    validateRelationships(
      manifest.protagonist.relationships,
      manifest.protagonist.id,
      characterIds,
      "manifest.json#protagonist/relationships",
      add,
    );
    if (!manifest.capabilities.map) {
      add("MAP_REQUIRED", "manifest.json#capabilities/map", "every story must enable the map");
    }
    reference(
      locationIds,
      manifest.initialLocationId,
      "UNKNOWN_LOCATION",
      "manifest.json#initialLocationId",
      add,
    );
    for (const [index, id] of manifest.initialConfirmedLocationIds.entries()) {
      reference(
        locationIds,
        id,
        "UNKNOWN_LOCATION",
        `manifest.json#initialConfirmedLocationIds/${index}`,
        add,
      );
    }
    if (!manifest.initialConfirmedLocationIds.includes(manifest.initialLocationId)) {
      add(
        "INITIAL_LOCATION_UNCONFIRMED",
        "manifest.json#initialConfirmedLocationIds",
        `initial location ${manifest.initialLocationId} must be confirmed`,
      );
    }
    reference(
      phaseIds,
      manifest.initialPhaseId,
      "UNKNOWN_PHASE",
      "manifest.json#initialPhaseId",
      add,
    );
    validateDuplicateValues(
      manifest.initialItemHolders.map(({ itemId }) => itemId),
      "manifest.json#initialItemHolders",
      "itemId",
      "initial item",
      add,
    );
    for (const [index, initial] of manifest.initialItemHolders.entries()) {
      const path = `manifest.json#initialItemHolders/${index}`;
      if (!reference(itemIds, initial.itemId, "UNKNOWN_ITEM", `${path}/itemId`, add)) {
        continue;
      }
      if (initial.holder.type === "location") {
        reference(
          locationIds,
          initial.holder.id,
          "UNKNOWN_LOCATION",
          `${path}/holder/id`,
          add,
        );
      } else if (initial.holder.type === "character") {
        reference(
          characterIds,
          initial.holder.id,
          "UNKNOWN_CHARACTER",
          `${path}/holder/id`,
          add,
        );
      } else if (initial.holder.id !== "player") {
        add(
          "INVALID_ITEM_HOLDER",
          `${path}/holder/id`,
          "player-held items must use holder id player",
        );
      }
      const item = items.find(({ id }) => id === initial.itemId);
      if (
        item &&
        (item.initialHolder.type !== initial.holder.type ||
          item.initialHolder.id !== initial.holder.id)
      ) {
        add(
          "INCONSISTENT_INITIAL_ITEM",
          path,
          `manifest holder for ${initial.itemId} must match its item definition`,
        );
      }
    }
    for (const [index, item] of items.entries()) {
      if (!manifest.initialItemHolders.some(({ itemId }) => itemId === item.id)) {
        add(
          "MISSING_INITIAL_ITEM",
          `${manifest.itemsFile}#items/${index}/initialHolder`,
          `item ${item.id} requires compact initialItemHolders metadata`,
        );
      }
    }
  }

  validateAsset(
    worldIndex?.formalMapImage,
    "world/index.json#formalMapImage",
  );
  validateConditions(
    worldIndex?.formalMapConditions ?? [],
    "world/index.json",
    locationIds,
    characterIds,
    itemIds,
    add,
    "formalMapConditions",
  );
  for (const [index, entry] of (worldIndex?.locations ?? []).entries()) {
    validateIndexExits(entry.id, entry.exits, index, worldIndex?.locations ?? [], locationIds, add);
  }
  for (const { entry, value } of locations) {
    validateChunkExits(entry, value, locations, locationIds, add);
    if (manifest) {
      const expectedItemIds = manifest.initialItemHolders
        .filter(
          ({ holder }) =>
            holder.type === "location" && holder.id === entry.id,
        )
        .map(({ itemId }) => itemId)
        .sort();
      if (
        !isDeepStrictEqual([...value.itemIds].sort(), expectedItemIds)
      ) {
        add(
          "LOCATION_ITEM_MISMATCH",
          `${entry.file}#itemIds`,
          `location ${entry.id} items must match its manifest initial holders`,
        );
      }
    }
    value.visibleCharacterIds.forEach((id, index) =>
      reference(
        characterIds,
        id,
        "UNKNOWN_CHARACTER",
        `${entry.file}#visibleCharacterIds/${index}`,
        add,
      ),
    );
    value.itemIds.forEach((id, index) =>
      reference(itemIds, id, "UNKNOWN_ITEM", `${entry.file}#itemIds/${index}`, add),
    );
    validateAsset(value.image, `${entry.file}#image`);
  }

  for (const [index, entry] of (characterIndex?.characters ?? []).entries()) {
    reference(
      locationIds,
      entry.initialLocationId,
      "UNKNOWN_LOCATION",
      `characters/index.json#characters/${index}/initialLocationId`,
      add,
    );
    for (const [schedIndex, slot] of (entry.schedule ?? []).entries()) {
      reference(
        locationIds,
        slot.locationId,
        "UNKNOWN_LOCATION",
        `characters/index.json#characters/${index}/schedule/${schedIndex}/locationId`,
        add,
      );
    }
  }
  for (const { entry, value } of characters) {
    if (value.initialLocationId !== entry.initialLocationId) {
      add(
        "CHARACTER_INDEX_MISMATCH",
        `${entry.file}#initialLocationId`,
        `character ${entry.id} initial location must match its index`,
      );
    }
    if ((value.mode ?? "ai") !== (entry.mode ?? "ai")) {
      add(
        "CHARACTER_INDEX_MISMATCH",
        `${entry.file}#mode`,
        `character ${entry.id} mode must match its index`,
      );
    }
    for (const [schedIndex, slot] of (value.schedule ?? []).entries()) {
      reference(
        locationIds,
        slot.locationId,
        "UNKNOWN_LOCATION",
        `${entry.file}#schedule/${schedIndex}/locationId`,
        add,
      );
    }
    for (const [ruleIndex, rule] of (value.scripted?.rules ?? []).entries()) {
      const rulePath = `${entry.file}#scripted/rules/${ruleIndex}`;
      validateConditions(
        rule.conditions,
        rulePath,
        locationIds,
        characterIds,
        itemIds,
        add,
      );
      validateEffects(
        rule.effects,
        rulePath,
        locationIds,
        characterIds,
        phaseIds,
        endingIds,
        itemIds,
        add,
      );
    }
    reference(
      locationIds,
      value.initialLocationId,
      "UNKNOWN_LOCATION",
      `${entry.file}#initialLocationId`,
      add,
    );
    if (manifest) {
      validateRelationships(
        value.relationships,
        value.id,
        new Set([...characterIds, manifest.protagonist.id]),
        `${entry.file}#relationships`,
        add,
      );
    }
    validateAsset(value.image, `${entry.file}#image`);
  }

  for (const [index, item] of items.entries()) {
    const path = `${manifest?.itemsFile ?? "items.json"}#items/${index}/initialHolder`;
    if (item.initialHolder.type === "location") {
      reference(locationIds, item.initialHolder.id, "UNKNOWN_LOCATION", path, add);
    } else if (item.initialHolder.type === "character") {
      reference(characterIds, item.initialHolder.id, "UNKNOWN_CHARACTER", path, add);
    } else if (item.initialHolder.id !== "player") {
      add(
        "INVALID_ITEM_HOLDER",
        path,
        "player-held items must use holder id player",
      );
    }
    for (const [targetIndex, targetId] of (item.useTargets ?? []).entries()) {
      if (
        !locationIds.has(targetId) &&
        !characterIds.has(targetId) &&
        !itemIds.has(targetId)
      ) {
        add(
          "UNKNOWN_ITEM_USE_TARGET",
          `${manifest?.itemsFile ?? "items.json"}#items/${index}/useTargets/${targetIndex}`,
          `unknown item use target ${targetId}`,
        );
      }
    }
    for (const [outcomeIndex, outcome] of item.useOutcomes.entries()) {
      const outcomePath = `${manifest?.itemsFile ?? "items.json"}#items/${index}/useOutcomes/${outcomeIndex}`;
      if (
        outcome.targetId !== undefined &&
        !item.useTargets?.includes(outcome.targetId)
      ) {
        add(
          "INVALID_ITEM_USE_TARGET",
          `${outcomePath}/targetId`,
          `item outcome target ${outcome.targetId} must be present in useTargets`,
        );
      }
      validateConditions(
        outcome.conditions,
        outcomePath,
        locationIds,
        characterIds,
        itemIds,
        add,
      );
      validateEffects(
        outcome.effects,
        outcomePath,
        locationIds,
        characterIds,
        phaseIds,
        endingIds,
        itemIds,
        add,
      );
    }
  }

  for (const [index, entry] of (storyIndex?.beats ?? []).entries()) {
    const path = `story/index.json#beats/${index}`;
    reference(phaseIds, entry.phaseId, "UNKNOWN_PHASE", `${path}/phaseId`, add);
    if (entry.locationId) {
      reference(locationIds, entry.locationId, "UNKNOWN_LOCATION", `${path}/locationId`, add);
    }
    entry.requiresBeatIds.forEach((id, dependencyIndex) =>
      reference(
        beatIds,
        id,
        "UNKNOWN_BEAT",
        `${path}/requiresBeatIds/${dependencyIndex}`,
        add,
      ),
    );
  }
  for (const { entry, value } of beats) {
    validateAsset(value.image, `${entry.file}#image`);
    validateConditions(value.conditions, entry.file, locationIds, characterIds, itemIds, add);
    validateEffects(value.effects, entry.file, locationIds, characterIds, phaseIds, endingIds, itemIds, add);
    value.blockedActors.forEach((blocked, index) => {
      const path = `${entry.file}#blockedActors/${index}`;
      reference(characterIds, blocked.characterId, "UNKNOWN_CHARACTER", `${path}/characterId`, add);
      if (blocked.alternateBeatId) {
        reference(beatIds, blocked.alternateBeatId, "UNKNOWN_BEAT", `${path}/alternateBeatId`, add);
        if (blocked.alternateBeatId === entry.id) {
          add(
            "SELF_ALTERNATE_BEAT",
            `${path}/alternateBeatId`,
            `beat ${entry.id} cannot alternate to itself`,
          );
        }
      }
      if (blocked.alternateEventId) {
        reference(
          eventIds,
          blocked.alternateEventId,
          "UNKNOWN_EVENT",
          `${path}/alternateEventId`,
          add,
        );
      }
    });
  }

  for (const [index, entry] of (storyIndex?.events ?? []).entries()) {
    const path = `story/index.json#events/${index}`;
    reference(phaseIds, entry.phaseId, "UNKNOWN_PHASE", `${path}/phaseId`, add);
    if (entry.locationId) {
      reference(locationIds, entry.locationId, "UNKNOWN_LOCATION", `${path}/locationId`, add);
    }
    entry.actorIds.forEach((id, actorIndex) =>
      reference(characterIds, id, "UNKNOWN_CHARACTER", `${path}/actorIds/${actorIndex}`, add),
    );
    if (entry.trigger?.type === "blocked_goal") {
      const goalId = entry.trigger.goalId;
      const goalIndex = storyIndex!.recoveryGoals.findIndex(
        (goal) => goal.goalId === goalId,
      );
      if (goalIndex < 0) {
        add(
          "UNKNOWN_RECOVERY_GOAL",
          `${path}/trigger/goalId`,
          `unknown recovery goal ${goalId}`,
        );
      } else {
        const goal = storyIndex!.recoveryGoals[goalIndex]!;
        if (
          !goal.recoveryEventIds.includes(entry.id) &&
          goal.alternateEventId !== entry.id
        ) {
          add(
            "INCONSISTENT_EVENT_TRIGGER",
            `${path}/trigger/goalId`,
            `event ${entry.id} is not configured for recovery goal ${goal.goalId}`,
          );
        }
      }
    }
    if (entry.trigger?.type === "random" && entry.forced) {
      add(
        "RANDOM_EVENT_FORCED",
        `${path}/forced`,
        `random event ${entry.id} cannot be forced`,
      );
    }
  }
  for (const { entry, value } of events) {
    validateAsset(value.image, `${entry.file}#image`);
    validateDuplicateEventActors(
      value.actorIds,
      `${entry.file}#actorIds`,
      add,
    );
    if (!isDeepStrictEqual(value.actorIds, entry.actorIds)) {
      add(
        "EVENT_INDEX_MISMATCH",
        `${entry.file}#actorIds`,
        `event ${entry.id} actors must match its index`,
      );
    }
    value.actorIds.forEach((id, index) =>
      reference(characterIds, id, "UNKNOWN_CHARACTER", `${entry.file}#actorIds/${index}`, add),
    );
    validateConditions(value.conditions, entry.file, locationIds, characterIds, itemIds, add);
    validateEffects(value.effects, entry.file, locationIds, characterIds, phaseIds, endingIds, itemIds, add);
  }

  for (const [goalIndex, goal] of (storyIndex?.recoveryGoals ?? []).entries()) {
    const goalPath = `story/index.json#recoveryGoals/${goalIndex}`;
    goal.blockedCharacterIds.forEach((characterId, index) =>
      reference(
        characterIds,
        characterId,
        "UNKNOWN_CHARACTER",
        `${goalPath}/blockedCharacterIds/${index}`,
        add,
      ),
    );
    for (const [eventIndex, eventId] of [
      ...goal.recoveryEventIds,
      goal.alternateEventId,
    ].entries()) {
      const path =
        eventIndex < goal.recoveryEventIds.length
          ? `${goalPath}/recoveryEventIds/${eventIndex}`
          : `${goalPath}/alternateEventId`;
      if (!reference(eventIds, eventId, "UNKNOWN_EVENT", path, add)) continue;
      const index = storyIndex!.events.findIndex((event) => event.id === eventId);
      const entry = storyIndex!.events[index]!;
      if (entry.trigger?.type === "random") {
        add(
          "RANDOM_EVENT_RECOVERY",
          path,
          `random event ${eventId} cannot be used by a recovery goal`,
        );
      }
      if (
        eventIndex === goal.recoveryEventIds.length &&
        entry.repeatable
      ) {
        add(
          "REPEATABLE_ALTERNATE_EVENT",
          path,
          `alternate event ${eventId} must be one-shot`,
        );
      }
      const chunk = events.find((event) => event.index === index)?.value;
      const indexMatches =
        entry.requiredFlags.includes(goal.blockedWhenFlag) &&
        entry.blockedGoalTags.includes(goal.goalId);
      const chunkMatches =
        chunk === undefined ||
        chunk.conditions.some(
          (condition) =>
            condition.type === "flag" &&
            condition.id === goal.blockedWhenFlag &&
            condition.equals,
        );
      if (!indexMatches || !chunkMatches) {
        add(
          "INCONSISTENT_RECOVERY_EVENT",
          path,
          `event ${eventId} must require flag ${goal.blockedWhenFlag} and goal ${goal.goalId}`,
        );
      }
    }
  }

  if (manifest?.capabilities.phone?.enabled && phoneIndex) {
    const phonePath = manifest.capabilities.phone.index;
    phoneIndex.contacts.forEach((contact, index) =>
      reference(
        characterIds,
        contact.id,
        "UNKNOWN_CHARACTER",
        `${phonePath}#contacts/${index}/id`,
        add,
      ),
    );
    phoneIndex.pages.forEach((page, index) =>
      validateConditions(
        page.conditions,
        `${phonePath}#pages/${index}`,
        locationIds,
        characterIds,
        itemIds,
        add,
      ),
    );
  }

  const itemsPath = manifest?.itemsFile ?? "items.json";
  items.forEach((item, itemIndex) => {
    item.capabilities?.communicator?.contacts.forEach((contact, contactIndex) =>
      reference(
        characterIds,
        contact.id,
        "UNKNOWN_CHARACTER",
        `${itemsPath}#${itemIndex}/capabilities/communicator/contacts/${contactIndex}/id`,
        add,
      ),
    );
    item.capabilities?.archive?.pages.forEach((page, pageIndex) =>
      validateConditions(
        page.conditions,
        `${itemsPath}#${itemIndex}/capabilities/archive/pages/${pageIndex}`,
        locationIds,
        characterIds,
        itemIds,
        add,
      ),
    );
  });

  validateEndingSites(storyIndex, beats, events, items, manifest, add);
  validateEndings(storyIndex, beats, beatIds, add);
}

function validateEndingSites(
  storyIndex: StoryIndex | undefined,
  beats: Array<Loaded<StoryIndex["beats"][number], BeatDefinition>>,
  events: Array<Loaded<StoryIndex["events"][number], EventDefinition>>,
  items: ItemDefinition[],
  manifest: Manifest | undefined,
  add: AddDiagnostic,
): void {
  if (!storyIndex) return;
  const endings = new Map(storyIndex.endings.map((ending) => [ending.id, ending]));
  const check = (
    effect: Effect,
    path: string,
    completedBeatIds: Set<string>,
  ): void => {
    if (effect.type !== "reach_ending") return;
    const ending = endings.get(effect.endingId);
    if (
      ending &&
      !ending.requiresBeatIds.every((id) => completedBeatIds.has(id))
    ) {
      add(
        "ENDING_BYPASS",
        path,
        `ending ${ending.id} can be reached before all required beats`,
      );
    }
  };

  for (const { entry, value } of beats) {
    const completed = predecessorsOf(entry.id, storyIndex);
    completed.add(entry.id);
    value.effects.forEach((effect, index) =>
      check(effect, `${entry.file}#effects/${index}`, completed),
    );
  }
  for (const { entry, value } of events) {
    value.effects.forEach((effect, index) =>
      check(effect, `${entry.file}#effects/${index}`, new Set()),
    );
  }
  for (const [itemIndex, item] of items.entries()) {
    for (const [outcomeIndex, outcome] of item.useOutcomes.entries()) {
      outcome.effects.forEach((effect, effectIndex) =>
        check(
          effect,
          `${manifest?.itemsFile ?? "items.json"}#items/${itemIndex}/useOutcomes/${outcomeIndex}/effects/${effectIndex}`,
          new Set(),
        ),
      );
    }
  }
}

function validateEndings(
  storyIndex: StoryIndex | undefined,
  beats: Array<Loaded<StoryIndex["beats"][number], BeatDefinition>>,
  beatIds: Set<string>,
  add: AddDiagnostic,
): void {
  if (!storyIndex) return;
  const loadedByIndex = new Map(beats.map((beat) => [beat.index, beat.value]));
  const reachable = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    storyIndex.beats.forEach((entry, index) => {
      if (
        !reachable.has(entry.id) &&
        loadedByIndex.has(index) &&
        entry.requiresBeatIds.every((id) => beatIds.has(id) && reachable.has(id))
      ) {
        reachable.add(entry.id);
        changed = true;
      }
    });
  }

  storyIndex.endings.forEach((ending, endingIndex) => {
    ending.requiresBeatIds.forEach((id, dependencyIndex) =>
      reference(
        beatIds,
        id,
        "UNKNOWN_BEAT",
        `story/index.json#endings/${endingIndex}/requiresBeatIds/${dependencyIndex}`,
        add,
      ),
    );
    const dependenciesReachable =
      ending.requiresBeatIds.length > 0 &&
      ending.requiresBeatIds.every((id) => reachable.has(id));
    const reachedByRequiredBeat = beats.some(({ entry, value }) => {
      if (
        !reachable.has(entry.id) ||
        !ending.requiresBeatIds.includes(entry.id) ||
        !value.effects.some(
          (effect) => effect.type === "reach_ending" && effect.endingId === ending.id,
        )
      ) {
        return false;
      }
      const predecessors = predecessorsOf(entry.id, storyIndex);
      return ending.requiresBeatIds.every(
        (id) => id === entry.id || predecessors.has(id),
      );
    });
    if (!dependenciesReachable || !reachedByRequiredBeat) {
      add(
        "UNREACHABLE_ENDING",
        `story/index.json#endings/${ending.id}`,
        `ending ${ending.id} is not reachable through its required beats`,
      );
    }
  });
  if (storyIndex.endings.length === 0) {
    add("UNREACHABLE_ENDING", "story/index.json#endings", "story has no reachable ending");
  }
}

function validateDirectorCandidateGroups(
  storyIndex: StoryIndex | undefined,
  worldIndex: WorldIndex | undefined,
  add: AddDiagnostic,
): void {
  if (!storyIndex || !worldIndex) return;
  for (const phase of storyIndex.phases) {
    const phaseEvents = storyIndex.events.filter(
      (event) =>
        event.phaseId === phase.id && event.trigger?.type !== "random",
    );
    for (const location of worldIndex.locations) {
      const count = phaseEvents.filter(
        (event) =>
          event.locationId === undefined || event.locationId === location.id,
      ).length;
      if (count > MAX_DIRECTOR_CANDIDATE_EVENTS) {
        add(
          "TOO_MANY_DIRECTOR_CANDIDATES",
          "story/index.json#events",
          `phase ${phase.id} at location ${location.id} has ${count} potential Director events; maximum is ${MAX_DIRECTOR_CANDIDATE_EVENTS}`,
        );
      }
    }
  }
}

function predecessorsOf(beatId: string, storyIndex: StoryIndex): Set<string> {
  const predecessors = new Set<string>();
  const pending = [
    ...(storyIndex.beats.find((entry) => entry.id === beatId)?.requiresBeatIds ?? []),
  ];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || predecessors.has(id)) continue;
    predecessors.add(id);
    const dependency = storyIndex.beats.find((entry) => entry.id === id);
    if (dependency) pending.push(...dependency.requiresBeatIds);
  }
  return predecessors;
}

function validateDuplicateIds(
  entries: Array<{ id: string }>,
  path: string,
  kind: string,
  add: AddDiagnostic,
  seen?: Set<string>,
): void {
  validateDuplicateValues(
    entries.map(({ id }) => id),
    path,
    "id",
    kind,
    add,
    seen,
  );
}

function validateDuplicateValues(
  values: string[],
  path: string,
  field: string,
  kind: string,
  add: AddDiagnostic,
  seen = new Set<string>(),
): void {
  values.forEach((value, index) => {
    if (seen.has(value)) {
      add("DUPLICATE_ID", `${path}/${index}/${field}`, `duplicate ${kind} id ${value}`);
    }
    seen.add(value);
  });
}

function validateDuplicateEventActors(
  actorIds: string[],
  path: string,
  add: AddDiagnostic,
): void {
  const seen = new Set<string>();
  actorIds.forEach((actorId, index) => {
    if (seen.has(actorId)) {
      add(
        "DUPLICATE_EVENT_ACTOR",
        `${path}/${index}`,
        `duplicate event actor ${actorId}`,
      );
    }
    seen.add(actorId);
  });
}

function validateRelationships(
  relationships: Array<{ characterId: string }>,
  ownerId: string,
  allowedIds: Set<string>,
  path: string,
  add: AddDiagnostic,
): void {
  const seen = new Set<string>();
  relationships.forEach(({ characterId }, index) => {
    const targetPath = `${path}/${index}/characterId`;
    if (seen.has(characterId)) {
      add(
        "DUPLICATE_RELATIONSHIP",
        targetPath,
        `duplicate relationship target ${characterId}`,
      );
    }
    seen.add(characterId);
    if (characterId === ownerId) {
      add("SELF_RELATIONSHIP", targetPath, "relationship cannot target its owner");
    } else {
      reference(allowedIds, characterId, "UNKNOWN_CHARACTER", targetPath, add);
    }
  });
}

function validateIndexExits(
  locationId: string,
  exits: string[],
  index: number,
  locations: WorldIndex["locations"],
  locationIds: Set<string>,
  add: AddDiagnostic,
): void {
  exits.forEach((exitId, exitIndex) => {
    const path = `world/index.json#locations/${index}/exits/${exitIndex}`;
    if (!reference(locationIds, exitId, "UNKNOWN_LOCATION", path, add)) return;
    if (!locations.some((location) => location.id === exitId && location.exits.includes(locationId))) {
      add("ONE_WAY_EXIT", path, `${exitId} does not exit back to ${locationId}`);
    }
  });
}

function validateChunkExits(
  entry: WorldIndex["locations"][number],
  location: LocationDefinition,
  locations: Array<Loaded<WorldIndex["locations"][number], LocationDefinition>>,
  locationIds: Set<string>,
  add: AddDiagnostic,
): void {
  if (entry.name !== location.name) {
    add(
      "LOCATION_INDEX_MISMATCH",
      `${entry.file}#name`,
      `location ${entry.id} name must match its map index`,
    );
  }
  const indexedExits = [...entry.exits].sort();
  const chunkExits = [...location.exits].sort();
  if (
    indexedExits.length !== chunkExits.length ||
    indexedExits.some((id, index) => id !== chunkExits[index])
  ) {
    add(
      "LOCATION_EXIT_MISMATCH",
      `${entry.file}#exits`,
      `location ${entry.id} exits must match its map index`,
    );
  }
  location.exits.forEach((exitId, index) => {
    const path = `${entry.file}#exits/${index}`;
    if (!reference(locationIds, exitId, "UNKNOWN_LOCATION", path, add)) return;
    if (
      !locations.some(
        (candidate) =>
          candidate.entry.id === exitId && candidate.value.exits.includes(entry.id),
      )
    ) {
      add("ONE_WAY_EXIT", path, `${exitId} does not exit back to ${entry.id}`);
    }
  });
}

function validateConditions(
  conditions: Condition[],
  path: string,
  locationIds: Set<string>,
  characterIds: Set<string>,
  itemIds: Set<string>,
  add: AddDiagnostic,
  collection = "conditions",
): void {
  conditions.forEach((condition, index) => {
    const conditionPath = `${path}#${collection}/${index}`;
    if (condition.type === "location") {
      if (condition.characterId !== "player") {
        reference(characterIds, condition.characterId, "UNKNOWN_CHARACTER", conditionPath, add);
      }
      reference(locationIds, condition.locationId, "UNKNOWN_LOCATION", conditionPath, add);
    } else if (condition.type === "item_holder") {
      reference(itemIds, condition.itemId, "UNKNOWN_ITEM", conditionPath, add);
      if (condition.holderType === "location") {
        reference(locationIds, condition.holderId, "UNKNOWN_LOCATION", conditionPath, add);
      } else if (condition.holderType === "character") {
        reference(characterIds, condition.holderId, "UNKNOWN_CHARACTER", conditionPath, add);
      } else if (condition.holderId !== "player") {
        add(
          "INVALID_ITEM_HOLDER",
          conditionPath,
          "player-held items must use holder id player",
        );
      }
    } else if (condition.type === "relationship") {
      reference(characterIds, condition.characterId, "UNKNOWN_CHARACTER", conditionPath, add);
    }
  });
}

function validateEffects(
  effects: Effect[],
  path: string,
  locationIds: Set<string>,
  characterIds: Set<string>,
  phaseIds: Set<string>,
  endingIds: Set<string>,
  itemIds: Set<string>,
  add: AddDiagnostic,
): void {
  effects.forEach((effect, index) => {
    const effectPath = `${path}#effects/${index}`;
    if (effect.type === "move_character") {
      reference(characterIds, effect.characterId, "UNKNOWN_CHARACTER", effectPath, add);
      reference(locationIds, effect.locationId, "UNKNOWN_LOCATION", effectPath, add);
    } else if (effect.type === "transfer_item") {
      reference(itemIds, effect.itemId, "UNKNOWN_ITEM", effectPath, add);
      if (effect.to.type === "location") {
        reference(locationIds, effect.to.id, "UNKNOWN_LOCATION", effectPath, add);
      } else if (effect.to.type === "character") {
        reference(characterIds, effect.to.id, "UNKNOWN_CHARACTER", effectPath, add);
      } else if (effect.to.id !== "player") {
        add(
          "INVALID_ITEM_HOLDER",
          effectPath,
          "player-held items must use holder id player",
        );
      }
    } else if (effect.type === "reveal_location") {
      reference(locationIds, effect.locationId, "UNKNOWN_LOCATION", effectPath, add);
    } else if (effect.type === "advance_phase") {
      reference(phaseIds, effect.phaseId, "UNKNOWN_PHASE", effectPath, add);
    } else if (effect.type === "reach_ending") {
      reference(endingIds, effect.endingId, "UNKNOWN_ENDING", effectPath, add);
    }
  });
}

function reference(
  ids: Set<string>,
  id: string,
  code: string,
  path: string,
  add: AddDiagnostic,
): boolean {
  if (ids.has(id)) return true;
  add(code, path, `unknown id ${id}`);
  return false;
}

function stableReadMessage(error: unknown, subject: string): string {
  const code = filesystemCode(error);
  if (code === "ENOENT") return `${subject} does not exist`;
  if (code === "EACCES" || code === "EPERM") return `${subject} is not readable`;
  if (error instanceof StoryPathError) return `${subject} path is invalid`;
  if (error instanceof SyntaxError) return `${subject} contains invalid JSON`;
  if (error instanceof ZodError) {
    const issues = error.issues
      .map((issue) => `${issue.path.join("/") || "<root>"}: ${issue.message}`)
      .join("; ");
    return `${subject} violates schema: ${issues}`;
  }
  return `${subject} could not be read`;
}

function filesystemCode(error: unknown): string | undefined {
  const code = record(error)?.code;
  return typeof code === "string" ? code : undefined;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDiagnostics(left: Diagnostic, right: Diagnostic): number {
  return (
    compareCodeUnits(left.code, right.code) ||
    compareCodeUnits(left.path, right.path) ||
    compareCodeUnits(left.message, right.message)
  );
}
