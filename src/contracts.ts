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
  | { type: "phone.message"; characterId: string; text: string }
  | { type: "item.search"; itemId: string; query: string }
  | {
      type: "item.communicate";
      itemId: string;
      characterId: string;
      mode: "call" | "message";
      text?: string;
    };

export type MemoryKind =
  | "canon"
  | "experienced"
  | "witnessed"
  | "hearsay"
  | "inference"
  | "reflection";

export type RelationshipMap = Record<
  string,
  { trust: number; suspicion: number; stance: string }
>;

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
  pinned?: boolean;
  archived?: boolean;
}

export interface WorldLogEntry {
  seq: number;
  runId: string;
  turn: number;
  actionType: string;
  locationId: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface CharacterDirection {
  characterId: string;
  objective: string;
  guidance: string;
  issuedTurn: number;
  expiresAtTurn: number;
}

export interface EntityLedgerEntry {
  characterId: string;
  entityId: string;
  stance: string;
  trust?: number;
  suspicion?: number;
  knownFacts: string[];
  updatedTurn: number;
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
  | {
      id: string;
      type: "item.device_used";
      actorId: "player";
      itemId: string;
      action: "search";
      target: string;
    }
  | {
      id: string;
      type: "item.device_used";
      actorId: "player";
      itemId: string;
      action: "call";
      target: string;
    }
  | {
      id: string;
      type: "item.device_used";
      actorId: "player";
      itemId: string;
      action: "message";
      target: string;
      text: string;
    }
  | { id: string; type: "character.waited"; actorId: string; locationId: string }
  | { id: string; type: "character.moved"; actorId: string; from: string; to: string }
  | { id: string; type: "director.relocated"; actorId: string; from: string; to: string }
  | { id: string; type: "schedule.relocated"; actorId: string; from: string; to: string }
  | {
      id: string;
      type: "character.spoke";
      actorId: string;
      text: string;
      channel: "local" | "phone.call" | "phone.message";
    }
  | {
      id: string;
      type: "npc.interaction";
      kind: "dialogue" | "activity" | "memory_exchange";
      actorIds: string[];
      locationId: string;
      summary: string;
      dialogue?: string;
      allowSecrets?: boolean;
      eavesdropped?: boolean;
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
  | {
      type: "transfer_item";
      itemId: string;
      to: { type: "player" | "location" | "character"; id: string };
    }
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

export interface ItemDeviceView {
  runId: string;
  itemId: string;
  name: string;
  communicator?: {
    label: string;
    contacts: Array<{
      id: string;
      name: string;
      actions: Array<"call" | "message">;
      callLabel?: string;
      messageLabel?: string;
    }>;
    history?: Array<{
      turn: number;
      contactId: string;
      action: "call" | "message";
      text?: string;
      reply?: string;
    }>;
  };
  archive?: {
    label: string;
    discoveredPages: Array<{
      id: string;
      title: string;
      snippet: string;
      body: string;
    }>;
  };
}

export interface GameView {
  runId: string;
  story: { id: string; title: string };
  turn: number;
  timeOfDay?: string;
  scene: { id: string; name: string; description: string; image?: string };
  exits: Array<{ id: string; name: string }>;
  presentCharacters: Array<{
    id: string;
    name: string;
    image?: string;
    mode?: "ai" | "scripted";
  }>;
  visibleItems: Array<{
    id: string;
    name: string;
    placement?: "portable" | "scene";
    actions: Array<"inspect" | "take" | "use">;
    useTargets?: Array<{ id: string; name: string }>;
  }>;
  inventoryEnabled?: boolean;
  inventory: Array<{
    id: string;
    name: string;
    actions: Array<"inspect" | "drop" | "use">;
    useTargets?: Array<{ id: string; name: string }>;
    deviceCapabilities?: {
      communicator?: string;
      archive?: string;
    };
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
  recentHistory?: Array<{ turn: number; narrative: string[] }>;
}
