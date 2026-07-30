import type { Database } from "bun:sqlite";

import type { GameView, RunSnapshot } from "../contracts";
import type { StoryRepository } from "../story/repository";

function compareIds(left: { id: string }, right: { id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function assetUrl(path: string): string {
  return `/api/story/assets/${path
    .slice("assets/".length)
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function latestNarrative(db: Database, run: RunSnapshot): string[] {
  if (run.turn === 0) return [];
  const row = db
    .query<{ result_json: string }, [string]>(
      "SELECT result_json FROM turn_requests WHERE run_id = ? ORDER BY rowid DESC LIMIT 1",
    )
    .get(run.id);
  if (!row) throw new Error("TURN_RESULT_NOT_FOUND");
  const result = JSON.parse(row.result_json) as unknown;
  if (
    result === null ||
    typeof result !== "object" ||
    !Array.isArray((result as { narrative?: unknown }).narrative) ||
    !(result as { narrative: unknown[] }).narrative.every(
      (line) => typeof line === "string",
    )
  ) {
    throw new Error("INVALID_TURN_RESULT");
  }
  return (result as { narrative: string[] }).narrative;
}

export async function toGameView({
  db,
  story,
  run,
}: {
  db: Database;
  story: StoryRepository;
  run: RunSnapshot;
}): Promise<GameView> {
  const location = await story.loadLocation(run.currentLocationId);
  const confirmed = new Set(
    db
      .query<{ discovery_id: string }, [string]>(
        "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'location'",
      )
      .all(run.id)
      .map(({ discovery_id }) => discovery_id),
  );
  const presentIds = Object.entries(run.characterLocations)
    .filter(
      ([id, locationId]) =>
        locationId === run.currentLocationId &&
        location.visibleCharacterIds.includes(id),
    )
    .map(([id]) => id)
    .sort();
  const presentCharacters = (
    await Promise.all(
      presentIds.map(async (id) => {
        const character = await story.loadCharacter(id);
        return { id: character.id, name: character.name };
      }),
    )
  ).sort(compareIds);
  const presentById = new Map(
    presentCharacters.map((character) => [character.id, character]),
  );

  const definitions =
    Object.keys(run.itemHolders).length === 0 ? [] : await story.loadItems();
  const itemById = new Map(definitions.map((item) => [item.id, item]));
  const visibleIds = Object.entries(run.itemHolders)
    .filter(
      ([id, holder]) =>
        holder.type === "location" &&
        holder.id === run.currentLocationId &&
        location.itemIds.includes(id),
    )
    .map(([id]) => id)
    .sort();
  const inventoryIds = Object.entries(run.itemHolders)
    .filter(([, holder]) => holder.type === "player")
    .map(([id]) => id)
    .sort();
  const visibleItems = visibleIds.flatMap((id) => {
    const item = itemById.get(id);
    return item
      ? [
          {
            id,
            name: item.name,
            actions: (["inspect", "take"] as const).filter((action) =>
              item.actions.includes(action),
            ),
          },
        ]
      : [];
  });
  const visibleById = new Map(visibleItems.map((item) => [item.id, item]));
  const inventoryDefinitions = inventoryIds.flatMap((id) => {
    const item = itemById.get(id);
    return item ? [item] : [];
  });
  const inventoryById = new Map(
    inventoryDefinitions.map((item) => [item.id, item]),
  );

  function publicTarget(
    id: string,
  ): { id: string; name: string } | undefined {
    if (id === location.id) return { id, name: location.name };
    const character = presentById.get(id);
    if (character) return character;
    const item = visibleById.get(id) ?? inventoryById.get(id);
    return item ? { id, name: item.name } : undefined;
  }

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
    return {
      id: item.id,
      name: item.name,
      actions,
      ...(actions.includes("use") && useTargets !== undefined
        ? { useTargets }
        : {}),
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

  let phone: GameView["phone"];
  if (story.manifest.capabilities.phone.enabled) {
    const index = await story.loadPhoneIndex();
    const discoveredIds = new Set(
      db
        .query<{ discovery_id: string }, [string]>(
          "SELECT discovery_id FROM discoveries WHERE run_id = ? AND kind = 'page'",
        )
        .all(run.id)
        .map(({ discovery_id }) => discovery_id),
    );
    const discoveredPages = await Promise.all(
      index.pages
        .filter(({ id }) => discoveredIds.has(id))
        .sort(compareIds)
        .map(async ({ id, title, snippet }) => {
          const page = await story.loadPhonePage(id);
          return { id, title, snippet, body: page.body };
        }),
    );
    phone = {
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
      discoveredPages,
    };
  }

  const ending = run.endingId
    ? story.storyIndex.endings.find(({ id }) => id === run.endingId)
    : undefined;
  return {
    runId: run.id,
    turn: run.turn,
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
    inventory,
    confirmedMap: { nodes, edges },
    ...(phone ? { phone } : {}),
    ...(ending ? { ending: { id: ending.id, title: ending.title } } : {}),
    narrative: latestNarrative(db, run),
  };
}
