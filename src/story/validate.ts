import { join } from "node:path";

import { StoryRepository } from "./repository";
import type {
  Condition,
  Effect,
  EventDefinition,
  ItemDefinition,
  LocationDefinition,
} from "./schema";

export interface Diagnostic {
  code: string;
  path: string;
  message: string;
}

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null ? (value as RecordValue) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function validateStory(root: string): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const add = (code: string, path: string, message: string): void => {
    const key = `${code}\0${path}\0${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      diagnostics.push({ code, path, message });
    }
  };

  let rawManifest: RecordValue;
  try {
    rawManifest = record(JSON.parse(await Bun.file(join(root, "manifest.json")).text())) ?? {};
  } catch (error) {
    add("INVALID_STORY", "manifest.json", errorMessage(error));
    return sortDiagnostics(diagnostics);
  }

  const phone = record(record(rawManifest.capabilities)?.phone);
  if (phone?.enabled === false && "index" in phone) {
    add(
      "PHONE_DISABLED_REFERENCE",
      "manifest.json#capabilities/phone/index",
      "disabled phone capability must not reference an index",
    );
    return sortDiagnostics(diagnostics);
  }

  if (!(await Bun.file(join(root, "world/index.json")).exists())) {
    add("MISSING_MAP_INDEX", "world/index.json", "story must define a map index");
  }

  let story: StoryRepository;
  try {
    story = await StoryRepository.open(root);
  } catch (error) {
    add("INVALID_STORY", "story", errorMessage(error));
    return sortDiagnostics(diagnostics);
  }

  const locationIds = new Set(story.worldIndex.locations.map(({ id }) => id));
  const characterIds = new Set(story.characterIndex.characters.map(({ id }) => id));
  const phaseIds = new Set(story.storyIndex.phases.map(({ id }) => id));
  const beatIds = new Set(story.storyIndex.beats.map(({ id }) => id));
  const eventIds = new Set(story.storyIndex.events.map(({ id }) => id));
  const endingIds = new Set(story.storyIndex.endings.map(({ id }) => id));
  const locations = new Map<string, LocationDefinition>();
  const items = new Map<string, ItemDefinition>();

  for (const entry of story.worldIndex.locations) {
    try {
      const location = await story.loadLocation(entry.id);
      locations.set(entry.id, location);
      if (location.id !== entry.id) {
        add("ID_MISMATCH", entry.file, `expected location id ${entry.id}, found ${location.id}`);
      }
    } catch (error) {
      add("INVALID_CHUNK", entry.file, errorMessage(error));
    }
  }

  const characters = new Map<string, Awaited<ReturnType<StoryRepository["loadCharacter"]>>>();
  for (const entry of story.characterIndex.characters) {
    try {
      const character = await story.loadCharacter(entry.id);
      characters.set(entry.id, character);
      if (character.id !== entry.id) {
        add("ID_MISMATCH", entry.file, `expected character id ${entry.id}, found ${character.id}`);
      }
    } catch (error) {
      add("INVALID_CHUNK", entry.file, errorMessage(error));
    }
  }

  const beats = new Map<string, Awaited<ReturnType<StoryRepository["loadBeat"]>>>();
  for (const entry of story.storyIndex.beats) {
    try {
      const beat = await story.loadBeat(entry.id);
      beats.set(entry.id, beat);
      if (beat.id !== entry.id) {
        add("ID_MISMATCH", entry.file, `expected beat id ${entry.id}, found ${beat.id}`);
      }
    } catch (error) {
      add("INVALID_CHUNK", entry.file, errorMessage(error));
    }
  }

  const events = new Map<string, EventDefinition>();
  for (const entry of story.storyIndex.events) {
    try {
      const event = await story.loadEvent(entry.id);
      events.set(entry.id, event);
      if (event.id !== entry.id) {
        add("ID_MISMATCH", entry.file, `expected event id ${entry.id}, found ${event.id}`);
      }
    } catch (error) {
      add("INVALID_CHUNK", entry.file, errorMessage(error));
    }
  }

  try {
    for (const item of await story.loadItems()) items.set(item.id, item);
  } catch (error) {
    add("INVALID_CHUNK", story.manifest.itemsFile, errorMessage(error));
  }
  const itemIds = new Set(items.keys());

  for (const asset of story.manifest.assets) {
    try {
      await story.loadAsset(asset);
    } catch (error) {
      add(
        errorMessage(error).includes("ENOENT") ? "MISSING_ASSET" : "INVALID_ASSET",
        asset,
        errorMessage(error),
      );
    }
  }

  if (story.manifest.capabilities.phone.enabled) {
    try {
      const index = await story.loadPhoneIndex();
      for (const contact of index.contacts) {
        reference(
          characterIds,
          contact.id,
          "UNKNOWN_CHARACTER",
          `${story.manifest.capabilities.phone.index}#contacts/${contact.id}`,
          add,
        );
      }
      for (const pageEntry of index.pages) {
        try {
          const page = await story.loadPhonePage(pageEntry.id);
          if (page.id !== pageEntry.id) {
            add(
              "ID_MISMATCH",
              pageEntry.file,
              `expected phone page id ${pageEntry.id}, found ${page.id}`,
            );
          }
        } catch (error) {
          add("INVALID_CHUNK", pageEntry.file, errorMessage(error));
        }
        validateConditions(
          pageEntry.conditions,
          `${story.manifest.capabilities.phone.index}#pages/${pageEntry.id}`,
          locationIds,
          characterIds,
          itemIds,
          add,
        );
      }
    } catch (error) {
      add("INVALID_CHUNK", story.manifest.capabilities.phone.index, errorMessage(error));
    }
  }

  if (!story.manifest.capabilities.map) {
    add("MAP_REQUIRED", "manifest.json#capabilities/map", "every story must enable the map");
  }
  reference(
    locationIds,
    story.manifest.initialLocationId,
    "UNKNOWN_LOCATION",
    "manifest.json#initialLocationId",
    add,
  );
  for (const id of story.manifest.initialConfirmedLocationIds) {
    reference(
      locationIds,
      id,
      "UNKNOWN_LOCATION",
      `manifest.json#initialConfirmedLocationIds/${id}`,
      add,
    );
  }
  if (!story.manifest.initialConfirmedLocationIds.includes(story.manifest.initialLocationId)) {
    add(
      "INITIAL_LOCATION_UNCONFIRMED",
      "manifest.json#initialConfirmedLocationIds",
      `initial location ${story.manifest.initialLocationId} must be confirmed`,
    );
  }
  reference(
    phaseIds,
    story.manifest.initialPhaseId,
    "UNKNOWN_PHASE",
    "manifest.json#initialPhaseId",
    add,
  );

  for (const entry of story.worldIndex.locations) {
    validateExits(
      entry.id,
      entry.exits,
      `world/index.json#locations/${entry.id}`,
      story.worldIndex.locations.map(({ id, exits }) => ({ id, exits })),
      locationIds,
      add,
    );
    const location = locations.get(entry.id);
    if (!location) continue;
    validateExits(
      entry.id,
      location.exits,
      entry.file,
      [...locations.values()],
      locationIds,
      add,
    );
    for (const id of location.visibleCharacterIds) {
      reference(characterIds, id, "UNKNOWN_CHARACTER", `${entry.file}#visibleCharacterIds/${id}`, add);
    }
    for (const id of location.itemIds) {
      reference(itemIds, id, "UNKNOWN_ITEM", `${entry.file}#itemIds/${id}`, add);
    }
    if (location.image) {
      if (!story.manifest.assets.includes(location.image)) {
        add("UNKNOWN_ASSET", `${entry.file}#image`, `unknown asset ${location.image}`);
      }
    }
  }

  for (const entry of story.characterIndex.characters) {
    reference(
      locationIds,
      entry.initialLocationId,
      "UNKNOWN_LOCATION",
      `characters/index.json#characters/${entry.id}/initialLocationId`,
      add,
    );
    const character = characters.get(entry.id);
    if (character) {
      reference(
        locationIds,
        character.initialLocationId,
        "UNKNOWN_LOCATION",
        `${entry.file}#initialLocationId`,
        add,
      );
    }
  }

  for (const [id, item] of items) {
    if (item.initialHolder.type === "location") {
      reference(
        locationIds,
        item.initialHolder.id,
        "UNKNOWN_LOCATION",
        `${story.manifest.itemsFile}#${id}/initialHolder`,
        add,
      );
    } else if (item.initialHolder.type === "character") {
      reference(
        characterIds,
        item.initialHolder.id,
        "UNKNOWN_CHARACTER",
        `${story.manifest.itemsFile}#${id}/initialHolder`,
        add,
      );
    }
  }

  for (const entry of story.storyIndex.beats) {
    const path = `story/index.json#beats/${entry.id}`;
    reference(phaseIds, entry.phaseId, "UNKNOWN_PHASE", `${path}/phaseId`, add);
    if (entry.locationId) {
      reference(locationIds, entry.locationId, "UNKNOWN_LOCATION", `${path}/locationId`, add);
    }
    const beat = beats.get(entry.id);
    if (beat) {
      validateConditions(beat.conditions, entry.file, locationIds, characterIds, itemIds, add);
      validateEffects(
        beat.effects,
        entry.file,
        locationIds,
        characterIds,
        phaseIds,
        endingIds,
        add,
      );
      beat.blockedActors.forEach((blocked, index) => {
        const path = `${entry.file}#blockedActors/${index}`;
        reference(characterIds, blocked.characterId, "UNKNOWN_CHARACTER", `${path}/characterId`, add);
        if (blocked.alternateBeatId) {
          reference(
            beatIds,
            blocked.alternateBeatId,
            "UNKNOWN_BEAT",
            `${path}/alternateBeatId`,
            add,
          );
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
  }

  for (const entry of story.storyIndex.events) {
    const path = `story/index.json#events/${entry.id}`;
    reference(phaseIds, entry.phaseId, "UNKNOWN_PHASE", `${path}/phaseId`, add);
    if (entry.locationId) {
      reference(locationIds, entry.locationId, "UNKNOWN_LOCATION", `${path}/locationId`, add);
    }
    for (const id of entry.actorIds) {
      reference(characterIds, id, "UNKNOWN_CHARACTER", `${path}/actorIds/${id}`, add);
    }
    const event = events.get(entry.id);
    if (event) {
      for (const id of event.actorIds) {
        reference(characterIds, id, "UNKNOWN_CHARACTER", `${entry.file}#actorIds/${id}`, add);
      }
      validateConditions(event.conditions, entry.file, locationIds, characterIds, itemIds, add);
      validateEffects(
        event.effects,
        entry.file,
        locationIds,
        characterIds,
        phaseIds,
        endingIds,
        add,
      );
    }
  }

  let reachableEnding = false;
  for (const ending of story.storyIndex.endings) {
    const missing = ending.requiresBeatIds.filter((id) => !beatIds.has(id));
    for (const id of missing) {
      reference(
        beatIds,
        id,
        "UNKNOWN_BEAT",
        `story/index.json#endings/${ending.id}/requiresBeatIds/${id}`,
        add,
      );
    }
    if (missing.length === 0) {
      reachableEnding = true;
    } else {
      add(
        "UNREACHABLE_ENDING",
        `story/index.json#endings/${ending.id}`,
        `missing required beats: ${missing.join(", ")}`,
      );
    }
  }
  if (!reachableEnding && story.storyIndex.endings.length === 0) {
    add("UNREACHABLE_ENDING", "story/index.json#endings", "story has no reachable ending");
  }

  return sortDiagnostics(diagnostics);
}

function validateExits(
  locationId: string,
  exits: string[],
  path: string,
  locations: Array<{ id: string; exits: string[] }>,
  locationIds: Set<string>,
  add: (code: string, path: string, message: string) => void,
): void {
  for (const exitId of exits) {
    if (!locationIds.has(exitId)) {
      add("UNKNOWN_LOCATION", `${path}#exits/${exitId}`, `unknown location ${exitId}`);
      continue;
    }
    if (!locations.find(({ id }) => id === exitId)?.exits.includes(locationId)) {
      add("ONE_WAY_EXIT", `${path}#exits/${exitId}`, `${exitId} does not exit back to ${locationId}`);
    }
  }
}

function validateConditions(
  conditions: Condition[],
  path: string,
  locationIds: Set<string>,
  characterIds: Set<string>,
  itemIds: Set<string>,
  add: (code: string, path: string, message: string) => void,
): void {
  conditions.forEach((condition, index) => {
    const conditionPath = `${path}#conditions/${index}`;
    if (condition.type === "location") {
      reference(characterIds, condition.characterId, "UNKNOWN_CHARACTER", conditionPath, add);
      reference(locationIds, condition.locationId, "UNKNOWN_LOCATION", conditionPath, add);
    } else if (condition.type === "item_holder") {
      reference(itemIds, condition.itemId, "UNKNOWN_ITEM", conditionPath, add);
      if (condition.holderType === "location") {
        reference(locationIds, condition.holderId, "UNKNOWN_LOCATION", conditionPath, add);
      } else if (condition.holderType === "character") {
        reference(characterIds, condition.holderId, "UNKNOWN_CHARACTER", conditionPath, add);
      }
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
  add: (code: string, path: string, message: string) => void,
): void {
  effects.forEach((effect, index) => {
    const effectPath = `${path}#effects/${index}`;
    if (effect.type === "move_character") {
      reference(characterIds, effect.characterId, "UNKNOWN_CHARACTER", effectPath, add);
      reference(locationIds, effect.locationId, "UNKNOWN_LOCATION", effectPath, add);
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
  add: (code: string, path: string, message: string) => void,
): void {
  if (!ids.has(id)) add(code, path, `unknown id ${id}`);
}

function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return diagnostics.sort(
    (left, right) =>
      left.code.localeCompare(right.code) ||
      left.path.localeCompare(right.path) ||
      left.message.localeCompare(right.message),
  );
}
