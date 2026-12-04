import type { Database } from "bun:sqlite";

import type {
  GameView,
  ItemDeviceView,
  PhoneView,
  RunSnapshot,
} from "../contracts";
import { conditionsMatch } from "../core/rules";
import { createSqliteStore } from "../store/sqlite-store";
import type { GameStore } from "../store/store";
import type { StoryRepository } from "../story/repository";

function compareIds(left: { id: string }, right: { id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function resolveStore(input: { db?: Database; store?: GameStore }): GameStore {
  if (input.store) return input.store;
  if (input.db) return createSqliteStore(input.db);
  throw new Error("STORE_REQUIRED");
}

export async function toGameView({
  db,
  store: providedStore,
  story,
  run,
  assetUrl,
}: {
  db?: Database;
  store?: GameStore;
  story: StoryRepository;
  run: RunSnapshot;
  assetUrl: (path: string) => string;
}): Promise<GameView> {
  const store = resolveStore({ db, store: providedStore });
  const latest = store.loadLatestTurnResult(run.id, run.turn);
  const location = await story.loadLocation(run.currentLocationId);
  const confirmed = store.loadDiscoveries(run.id, "location");
  const presentIds = Object.entries(run.characterLocations)
    .filter(
      ([id, locationId]) =>
        locationId === run.currentLocationId &&
        location.visibleCharacterIds.includes(id),
    )
    .map(([id]) => id)
    .sort();
  const characterModeById = new Map(
    story.characterIndex.characters.map((entry) => [entry.id, entry.mode ?? "ai"]),
  );
  const presentCharacters = (
    await Promise.all(
      presentIds.map(async (id) => {
        const character = await story.loadCharacter(id);
        const mode = characterModeById.get(id) ?? character.mode ?? "ai";
        return {
          id: character.id,
          name: character.name,
          ...(character.image ? { image: assetUrl(character.image) } : {}),
          ...(mode === "scripted" ? { mode: "scripted" as const } : {}),
        };
      }),
    )
  ).sort(compareIds);
  const presentById = new Map(
    presentCharacters.map((character) => [character.id, character]),
  );

  const visibleIds = Object.entries(run.itemHolders)
    .filter(
      ([, holder]) =>
        holder.type === "location" &&
        holder.id === run.currentLocationId,
    )
    .map(([id]) => id)
    .sort();
  const inventoryIds = Object.entries(run.itemHolders)
    .filter(([, holder]) => holder.type === "player")
    .map(([id]) => id)
    .sort();
  const definitions =
    visibleIds.length === 0 && inventoryIds.length === 0
      ? []
      : await story.loadItems();
  const itemById = new Map(definitions.map((item) => [item.id, item]));
  const inventoryEnabled = story.manifest.capabilities.inventory;
  const inventoryDefinitions = inventoryIds.flatMap((id) => {
    const item = itemById.get(id);
    return item ? [item] : [];
  });
  const inventoryById = new Map(
    inventoryDefinitions.map((item) => [item.id, item]),
  );
  const visibleDefinitions = visibleIds.flatMap((id) => {
    const item = itemById.get(id);
    return item ? [item] : [];
  });
  const visibleDefById = new Map(
    visibleDefinitions.map((item) => [item.id, item]),
  );

  function publicTarget(
    id: string,
  ): { id: string; name: string } | undefined {
    if (id === location.id) return { id, name: location.name };
    const character = presentById.get(id);
    if (character) return { id: character.id, name: character.name };
    const item = visibleDefById.get(id) ?? inventoryById.get(id);
    return item ? { id, name: item.name } : undefined;
  }

  const visibleItems = visibleDefinitions.sort(compareIds).map((item) => {
    const isSceneItem = item.placement === "scene";
    const useTargets = isSceneItem
      ? item.useTargets
          ?.flatMap((id) => {
            const target = publicTarget(id);
            return target ? [target] : [];
          })
          .sort(compareIds)
      : undefined;
    const actions: Array<"inspect" | "take" | "use"> = [];
    if (item.actions.includes("inspect")) actions.push("inspect");
    if (!isSceneItem && inventoryEnabled && item.actions.includes("take")) {
      actions.push("take");
    }
    if (
      isSceneItem &&
      item.actions.includes("use") &&
      (useTargets === undefined || useTargets.length > 0)
    ) {
      actions.push("use");
    }
    return {
      id: item.id,
      name: item.name,
      ...(isSceneItem ? { placement: "scene" as const } : {}),
      actions,
      ...(actions.includes("use") && useTargets !== undefined
        ? { useTargets }
        : {}),
    };
  });

  const inventory = inventoryDefinitions.sort(compareIds).map((item) => {
    const useTargets = item.useTargets
      ?.flatMap((id) => {
        const target = publicTarget(id);
        return target ? [target] : [];
      })
      .sort(compareIds);
    const actions = (["inspect", "drop", "use"] as const).filter(
      (action) =>
        item.actions.includes(action) &&
        (action !== "use" ||
          useTargets === undefined ||
          useTargets.length > 0),
    );
    const deviceCapabilities =
      item.capabilities?.communicator || item.capabilities?.archive
        ? {
            ...(item.capabilities.communicator
              ? { communicator: item.capabilities.communicator.label ?? item.name }
              : {}),
            ...(item.capabilities.archive
              ? { archive: item.capabilities.archive.label ?? item.name }
              : {}),
          }
        : undefined;
    return {
      id: item.id,
      name: item.name,
      actions,
      ...(actions.includes("use") && useTargets !== undefined
        ? { useTargets }
        : {}),
      ...(deviceCapabilities ? { deviceCapabilities } : {}),
    };
  });

  const nodes = story.worldIndex.locations
    .filter(({ id }) => confirmed.has(id))
    .map(({ id, name }) => ({ id, name }))
    .sort(compareIds);
  const edgeKeys = new Set<string>();
  for (const node of story.worldIndex.locations) {
    if (!confirmed.has(node.id)) continue;
    for (const exit of node.exits) {
      if (!confirmed.has(exit)) continue;
      edgeKeys.add([node.id, exit].sort().join("\0"));
    }
  }
  const edges = [...edgeKeys]
    .sort()
    .map((edge) => edge.split("\0") as [string, string]);

  const ending = run.endingId
    ? story.storyIndex.endings.find(({ id }) => id === run.endingId)
    : undefined;
  const storyImages = latest?.events.flatMap((event) =>
    event.type === "story.event" && event.image
      ? [{ image: assetUrl(event.image), alt: event.summary }]
      : [],
  );
  const recentHistory =
    run.turn > 0
      ? store
          .loadCommittedTurns(run.id)
          .filter((entry) => entry.narrative.length > 0)
          .slice(-10)
          .map((entry) => ({
            turn: entry.turn,
            narrative: entry.narrative,
          }))
      : [];
  const timeCycle = story.manifest.timeCycle;
  const timeOfDay = timeCycle
    ? timeCycle.periods[
        Math.floor(run.turn / timeCycle.turnsPerPeriod) % timeCycle.periods.length
      ]
    : undefined;
  return {
    runId: run.id,
    story: {
      id: story.manifest.id,
      title: story.manifest.title,
    },
    turn: run.turn,
    ...(timeOfDay ? { timeOfDay } : {}),
    scene: {
      id: location.id,
      name: location.name,
      description: location.description,
      ...(location.image ? { image: assetUrl(location.image) } : {}),
    },
    exits: story.worldIndex.locations
      .filter(
        ({ id }) => location.exits.includes(id) && confirmed.has(id),
      )
      .map(({ id, name }) => ({ id, name }))
      .sort(compareIds),
    presentCharacters,
    visibleItems,
    ...(inventoryEnabled ? {} : { inventoryEnabled: false }),
    inventory: inventoryEnabled ? inventory : [],
    confirmedMap: {
      nodes,
      edges,
      ...(story.worldIndex.formalMapImage &&
      conditionsMatch(run, story.worldIndex.formalMapConditions)
        ? { image: assetUrl(story.worldIndex.formalMapImage) }
        : {}),
    },
    ...(storyImages && storyImages.length > 0 ? { storyImages } : {}),
    ...(story.manifest.capabilities.phone?.enabled ? { phone: true as const } : {}),
    ...(ending ? { ending: { id: ending.id, title: ending.title } } : {}),
    narrative: latest?.narrative ?? [],
    ...(recentHistory.length > 0 ? { recentHistory } : {}),
  };
}

export async function toItemDeviceView({
  db,
  store: providedStore,
  story,
  run,
  itemId,
}: {
  db?: Database;
  store?: GameStore;
  story: StoryRepository;
  run: RunSnapshot;
  itemId: string;
}): Promise<ItemDeviceView> {
  const store = resolveStore({ db, store: providedStore });
  const holder = run.itemHolders[itemId];
  if (!holder || holder.type !== "player") {
    throw new Error("ITEM_NOT_IN_INVENTORY");
  }
  const items = await story.loadItems();
  const item = items.find(({ id }) => id === itemId);
  if (!item) throw new Error("ITEM_NOT_IN_INVENTORY");
  const capabilities = item.capabilities;
  if (!capabilities?.communicator && !capabilities?.archive) {
    throw new Error("ITEM_COMMUNICATOR_UNAVAILABLE");
  }

  let communicator: ItemDeviceView["communicator"];
  if (capabilities.communicator) {
    const comm = capabilities.communicator;
    const history = comm.history
      ? store.loadCommittedTurns(run.id).flatMap((result) =>
          result.events.flatMap((event, eventIndex) => {
            if (
              event.type !== "item.device_used" ||
              event.itemId !== itemId ||
              event.action === "search" ||
              !comm.contacts.some(({ id }) => id === event.target)
            ) {
              return [];
            }
            const nextActionIndex = result.events.findIndex(
              (candidate, candidateIndex) =>
                candidateIndex > eventIndex &&
                candidate.type === "item.device_used",
            );
            const reply = result.events.find(
              (candidate, candidateIndex) =>
                candidateIndex > eventIndex &&
                (nextActionIndex === -1 || candidateIndex < nextActionIndex) &&
                candidate.type === "character.spoke" &&
                candidate.actorId === event.target &&
                candidate.channel === `phone.${event.action}`,
            );
            return [
              {
                turn: result.turn,
                contactId: event.target,
                action: event.action,
                ...(event.action === "message" ? { text: event.text } : {}),
                ...(reply?.type === "character.spoke"
                  ? { reply: reply.text }
                  : {}),
              },
            ];
          }),
        )
      : undefined;
    communicator = {
      label: comm.label ?? item.name,
      contacts: comm.contacts
        .map(({ id, name, callable, messageable, callLabel, messageLabel }) => ({
          id,
          name,
          actions: [
            ...(callable ? (["call"] as const) : []),
            ...(messageable ? (["message"] as const) : []),
          ],
          ...(callLabel ? { callLabel } : {}),
          ...(messageLabel ? { messageLabel } : {}),
        }))
        .sort(compareIds),
      ...(history ? { history } : {}),
    };
  }

  let archive: ItemDeviceView["archive"];
  if (capabilities.archive) {
    const discoveredIds = store.loadDiscoveries(run.id, "page");
    const discoveredPages = await Promise.all(
      capabilities.archive.pages
        .filter(({ id }) => discoveredIds.has(id))
        .sort(compareIds)
        .map(async ({ id, title, snippet }) => {
          const page = await story.loadItemArchivePage(itemId, id);
          return { id, title, snippet, body: page.body };
        }),
    );
    archive = {
      label: capabilities.archive.label ?? item.name,
      discoveredPages,
    };
  }

  return {
    runId: run.id,
    itemId: item.id,
    name: item.name,
    ...(communicator ? { communicator } : {}),
    ...(archive ? { archive } : {}),
  };
}

export async function toPhoneView({
  db,
  store: providedStore,
  story,
  run,
}: {
  db?: Database;
  store?: GameStore;
  story: StoryRepository;
  run: RunSnapshot;
}): Promise<PhoneView> {
  const store = resolveStore({ db, store: providedStore });
  if (!story.manifest.capabilities.phone?.enabled) {
    throw new Error("PHONE_UNAVAILABLE");
  }
  const index = await story.loadPhoneIndex();
  const discoveredIds = store.loadDiscoveries(run.id, "page");
  const discoveredPages = await Promise.all(
    index.pages
      .filter(({ id }) => discoveredIds.has(id))
      .sort(compareIds)
      .map(async ({ id, title, snippet }) => {
        const page = await story.loadPhonePage(id);
        return { id, title, snippet, body: page.body };
      }),
  );
  // ponytail: scans committed turns on demand; add an indexed history table only when long campaigns measure a problem.
  const history = index.history
    ? store.loadCommittedTurns(run.id).flatMap((result) =>
        result.events.flatMap((event, eventIndex) => {
          if (
            event.type !== "phone.used" ||
            event.action === "search" ||
            !index.contacts.some(({ id }) => id === event.target)
          ) {
            return [];
          }
          const nextPhoneActionIndex = result.events.findIndex(
            (candidate, candidateIndex) =>
              candidateIndex > eventIndex && candidate.type === "phone.used",
          );
          const reply = result.events.find(
            (candidate, candidateIndex) =>
              candidateIndex > eventIndex &&
              (nextPhoneActionIndex === -1 ||
                candidateIndex < nextPhoneActionIndex) &&
              candidate.type === "character.spoke" &&
              candidate.actorId === event.target &&
              candidate.channel === `phone.${event.action}`,
          );
          return [
            {
              turn: result.turn,
              contactId: event.target,
              action: event.action,
              ...(event.action === "message" ? { text: event.text } : {}),
              ...(reply?.type === "character.spoke"
                ? { reply: reply.text }
                : {}),
            },
          ];
        }),
      )
    : undefined;
  return {
    runId: run.id,
    contacts: index.contacts
      .map(({ id, name, callable, messageable }) => ({
        id,
        name,
        actions: [
          ...(callable ? (["call"] as const) : []),
          ...(messageable ? (["message"] as const) : []),
        ],
      }))
      .sort(compareIds),
    browser: index.browser,
    ...(history ? { history } : {}),
    discoveredPages,
  };
}
