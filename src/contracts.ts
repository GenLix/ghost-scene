export type PlayerAction =
  | { type: "move"; to: string }
  | { type: "wait" }
  | { type: "talk"; characterId: string; text: string }
  | { type: "inspect"; targetId: string }
  | { type: "take"; itemId: string }
  | { type: "drop"; itemId: string }
  | { type: "use"; itemId: string; targetId?: string }
  | { type: "phone.search"; query: string }
  | { type: "phone.call"; characterId: string }
  | { type: "phone.message"; characterId: string; text: string };

export type MemoryKind = "experienced" | "witnessed" | "hearsay";

export interface RunSnapshot {
  id: string;
  installationId: string;
  storyId: string;
  storyVersion: string;
  turn: number;
  currentLocationId: string;
  phaseId: string;
  endingId?: string;
  flags: Record<string, boolean>;
  characterLocations: Record<string, string>;
  itemHolders: Record<string, { type: "player" | "location" | "character"; id: string }>;
}

export interface CharacterState {
  characterId: string;
  locationId: string;
  values: Record<string, string | number | boolean>;
}

export interface MemoryRecord {
  id: string;
  characterId: string;
  eventId: string;
  kind: MemoryKind;
  sourceCharacterId?: string;
  turn: number;
  locationId: string;
  summary: string;
  importance: number;
  credibility: number;
  tags: string[];
}

export type WorldEvent =
  | { id: string; type: "player.moved"; actorId: "player"; from: string; to: string }
  | { id: string; type: "player.spoke"; actorId: "player"; characterId: string; text: string }
  | { id: string; type: "player.inspected"; actorId: "player"; targetId: string }
  | { id: string; type: "player.waited"; actorId: "player"; locationId: string }
  | {
      id: string;
      type: "item.changed";
      actorId: string;
      itemId: string;
      action: "take" | "drop" | "use";
      targetId?: string;
    }
  | { id: string; type: "phone.used"; actorId: "player"; action: "search"; target: string }
  | { id: string; type: "phone.used"; actorId: "player"; action: "call"; target: string }
  | {
      id: string;
      type: "phone.used";
      actorId: "player";
      action: "message";
      target: string;
      text: string;
    }
  | { id: string; type: "character.waited"; actorId: string; locationId: string }
  | { id: string; type: "character.moved"; actorId: string; from: string; to: string }
  | {
      id: string;
      type: "character.spoke";
      actorId: string;
      text: string;
      channel: "local" | "phone.call" | "phone.message";
    }
  | {
      id: string;
      type: "story.event";
      source: "beat" | "event";
      eventId: string;
      actorIds: string[];
      locationId: string;
      summary: string;
      narrative: string[];
      image?: string;
    };

export type ValidationResult = { ok: true } | { ok: false; code: string };

export type StateMutation =
  | { type: "set_flag"; id: string; value: boolean }
  | { type: "move_character"; characterId: string; locationId: string }
  | { type: "reveal_location"; locationId: string }
  | { type: "advance_phase"; phaseId: string }
  | { type: "reach_ending"; endingId: string };

export interface TurnResult {
  turn: number;
  narrative: string[];
  events: WorldEvent[];
}

export interface PhoneView {
  runId: string;
  contacts: Array<{
    id: string;
    name: string;
    actions: Array<"call" | "message">;
  }>;
  browser: boolean;
  history?: Array<{
    turn: number;
    contactId: string;
    action: "call" | "message";
    text?: string;
    reply?: string;
  }>;
  discoveredPages: Array<{
    id: string;
    title: string;
    snippet: string;
    body: string;
  }>;
}

export interface GameView {
  runId: string;
  story: { id: string; title: string };
  turn: number;
  scene: { id: string; name: string; description: string; image?: string };
  exits: Array<{ id: string; name: string }>;
  presentCharacters: Array<{ id: string; name: string; image?: string }>;
  visibleItems: Array<{
    id: string;
    name: string;
    actions: Array<"inspect" | "take">;
  }>;
  inventory: Array<{
    id: string;
    name: string;
    actions: Array<"inspect" | "drop" | "use">;
    useTargets?: Array<{ id: string; name: string }>;
  }>;
  confirmedMap: {
    nodes: Array<{ id: string; name: string }>;
    edges: Array<[string, string]>;
    image?: string;
  };
  storyImages?: Array<{ image: string; alt: string }>;
  phone?: true;
  ending?: { id: string; title: string };
  narrative: string[];
}
