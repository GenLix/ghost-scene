import type {
  PlayerAction,
  RelationshipMap,
  RunSnapshot,
  StateMutation,
  ValidationResult,
  WorldEvent,
} from "../contracts";
import type {
  CharacterDefinition,
  Condition,
  Effect,
  ItemDefinition,
  LocationDefinition,
} from "../story/schema";

export interface RuleContext {
  run: RunSnapshot;
  currentLocation: LocationDefinition;
  confirmedLocationIds: Set<string>;
  presentCharacterIds: Set<string>;
  inventoryEnabled?: boolean;
  inventoryItemIds: Set<string>;
  visibleItemIds: Set<string>;
  itemDefinitions: Map<string, ItemDefinition>;
  phone?: {
    browser: boolean;
    callableCharacterIds: Set<string>;
    messageableCharacterIds: Set<string>;
  };
}

export interface NpcRuleContext {
  characterId: string;
  location: LocationDefinition;
}

const valid: ValidationResult = { ok: true };

function invalid(code: string): ValidationResult {
  return { ok: false, code };
}

function accessibleItem(context: RuleContext, id: string): boolean {
  return context.visibleItemIds.has(id) ||
    (context.inventoryEnabled !== false && context.inventoryItemIds.has(id));
}

export function validateAction(context: RuleContext, action: PlayerAction): ValidationResult {
  switch (action.type) {
    case "move":
      return context.currentLocation.exits.includes(action.to) &&
        context.confirmedLocationIds.has(action.to)
        ? valid
        : invalid("UNKNOWN_OR_UNREACHABLE_LOCATION");
    case "wait":
      return valid;
    case "talk":
      if (!context.presentCharacterIds.has(action.characterId)) return invalid("CHARACTER_NOT_PRESENT");
      return action.text.trim().length > 0 ? valid : invalid("EMPTY_MESSAGE_TEXT");
    case "inspect":
      return action.targetId === context.currentLocation.id ||
        context.presentCharacterIds.has(action.targetId) ||
        (accessibleItem(context, action.targetId) &&
          context.itemDefinitions.get(action.targetId)?.actions.includes("inspect"))
        ? valid
        : invalid("TARGET_NOT_ACCESSIBLE");
    case "take": {
      if (context.inventoryEnabled === false) return invalid("INVENTORY_UNAVAILABLE");
      if (!context.visibleItemIds.has(action.itemId)) return invalid("ITEM_NOT_VISIBLE");
      const item = context.itemDefinitions.get(action.itemId);
      if (item?.placement === "scene") return invalid("ITEM_NOT_TAKEABLE");
      return item?.actions.includes("take")
        ? valid
        : invalid("ITEM_NOT_TAKEABLE");
    }
    case "drop": {
      if (context.inventoryEnabled === false) return invalid("INVENTORY_UNAVAILABLE");
      if (!context.inventoryItemIds.has(action.itemId)) {
        return invalid("ITEM_NOT_IN_INVENTORY");
      }
      return context.itemDefinitions.get(action.itemId)?.actions.includes("drop")
        ? valid
        : invalid("ITEM_NOT_DROPPABLE");
    }
    case "use": {
      const item = context.itemDefinitions.get(action.itemId);
      const isSceneUse =
        item?.placement === "scene" && context.visibleItemIds.has(action.itemId);
      if (!isSceneUse) {
        if (context.inventoryEnabled === false) return invalid("INVENTORY_UNAVAILABLE");
        if (!context.inventoryItemIds.has(action.itemId)) {
          return invalid("ITEM_NOT_IN_INVENTORY");
        }
      }
      if (!item?.actions.includes("use")) return invalid("ITEM_NOT_USABLE");
      if (item.useTargets === undefined) {
        return action.targetId === undefined
          ? valid
          : invalid("USE_TARGET_NOT_AUTHORED");
      }
      if (
        action.targetId === undefined ||
        !item.useTargets.includes(action.targetId)
      ) {
        return invalid("USE_TARGET_NOT_AUTHORED");
      }
      return action.targetId === context.currentLocation.id ||
        context.presentCharacterIds.has(action.targetId) ||
        accessibleItem(context, action.targetId)
        ? valid
        : invalid("USE_TARGET_NOT_ACCESSIBLE");
    }
    case "phone.search":
      if (!context.phone) return invalid("PHONE_UNAVAILABLE");
      if (!context.phone.browser) return invalid("PHONE_BROWSER_UNAVAILABLE");
      return action.query.trim().length > 0 ? valid : invalid("EMPTY_SEARCH_QUERY");
    case "phone.call":
      if (!context.phone) return invalid("PHONE_UNAVAILABLE");
      return context.phone.callableCharacterIds.has(action.characterId)
        ? valid
        : invalid("CHARACTER_NOT_CALLABLE");
    case "phone.message":
      if (!context.phone) return invalid("PHONE_UNAVAILABLE");
      if (!context.phone.messageableCharacterIds.has(action.characterId)) {
        return invalid("CHARACTER_NOT_MESSAGEABLE");
      }
      return action.text.trim().length > 0 ? valid : invalid("EMPTY_MESSAGE_TEXT");
    case "item.search": {
      if (context.inventoryEnabled === false) return invalid("INVENTORY_UNAVAILABLE");
      if (!context.inventoryItemIds.has(action.itemId)) {
        return invalid("ITEM_NOT_IN_INVENTORY");
      }
      const item = context.itemDefinitions.get(action.itemId);
      if (!item?.capabilities?.archive) return invalid("ITEM_ARCHIVE_UNAVAILABLE");
      return action.query.trim().length > 0 ? valid : invalid("EMPTY_SEARCH_QUERY");
    }
    case "item.communicate": {
      if (context.inventoryEnabled === false) return invalid("INVENTORY_UNAVAILABLE");
      if (!context.inventoryItemIds.has(action.itemId)) {
        return invalid("ITEM_NOT_IN_INVENTORY");
      }
      const item = context.itemDefinitions.get(action.itemId);
      const communicator = item?.capabilities?.communicator;
      if (!communicator) return invalid("ITEM_COMMUNICATOR_UNAVAILABLE");
      const contact = communicator.contacts.find(({ id }) => id === action.characterId);
      if (action.mode === "call") {
        return contact?.callable ? valid : invalid("CHARACTER_NOT_CALLABLE");
      }
      if (!contact?.messageable) return invalid("CHARACTER_NOT_MESSAGEABLE");
      return typeof action.text === "string" && action.text.trim().length > 0
        ? valid
        : invalid("EMPTY_MESSAGE_TEXT");
    }
    default:
      return invalid("UNKNOWN_ACTION_TYPE");
  }
}

export function applyAction(context: RuleContext, action: PlayerAction): WorldEvent[] {
  const validation = validateAction(context, action);
  if (!validation.ok) throw new Error(validation.code);

  const id = `${context.run.id}:${context.run.turn + 1}:root`;
  switch (action.type) {
    case "move":
      return [
        {
          id,
          type: "player.moved",
          actorId: "player",
          from: context.run.currentLocationId,
          to: action.to,
        },
      ];
    case "wait":
      return [
        {
          id,
          type: "player.waited",
          actorId: "player",
          locationId: context.run.currentLocationId,
        },
      ];
    case "talk":
      return [
        {
          id,
          type: "player.spoke",
          actorId: "player",
          characterId: action.characterId,
          text: action.text,
        },
      ];
    case "inspect":
      return [{ id, type: "player.inspected", actorId: "player", targetId: action.targetId }];
    case "take":
    case "drop":
      return [
        {
          id,
          type: "item.changed",
          actorId: "player",
          itemId: action.itemId,
          action: action.type,
        },
      ];
    case "use":
      return [
        {
          id,
          type: "item.changed",
          actorId: "player",
          itemId: action.itemId,
          action: "use",
          ...(action.targetId === undefined ? {} : { targetId: action.targetId }),
        },
      ];
    case "phone.search":
      return [
        {
          id,
          type: "phone.used",
          actorId: "player",
          action: "search",
          target: action.query,
        },
      ];
    case "phone.call":
      return [
        {
          id,
          type: "phone.used",
          actorId: "player",
          action: "call",
          target: action.characterId,
        },
      ];
    case "phone.message":
      return [
        {
          id,
          type: "phone.used",
          actorId: "player",
          action: "message",
          target: action.characterId,
          text: action.text,
        },
      ];
    case "item.search":
      return [
        {
          id,
          type: "item.device_used",
          actorId: "player",
          itemId: action.itemId,
          action: "search",
          target: action.query,
        },
      ];
    case "item.communicate":
      return action.mode === "call"
        ? [
            {
              id,
              type: "item.device_used",
              actorId: "player",
              itemId: action.itemId,
              action: "call",
              target: action.characterId,
            },
          ]
        : [
            {
              id,
              type: "item.device_used",
              actorId: "player",
              itemId: action.itemId,
              action: "message",
              target: action.characterId,
              text: action.text ?? "",
            },
          ];
  }
}

export function validateNpcAction(
  context: NpcRuleContext,
  action: PlayerAction,
): ValidationResult {
  if (action.type === "wait") return valid;
  if (action.type === "move") {
    return context.location.exits.includes(action.to)
      ? valid
      : invalid("NPC_LOCATION_NOT_ADJACENT");
  }
  return invalid("NPC_ACTION_NOT_ALLOWED");
}

export function applyNpcAction(
  context: NpcRuleContext,
  action: PlayerAction,
  eventId: string,
): WorldEvent {
  const validation = validateNpcAction(context, action);
  if (!validation.ok) throw new Error(validation.code);
  if (action.type === "wait") {
    return {
      id: eventId,
      type: "character.waited",
      actorId: context.characterId,
      locationId: context.location.id,
    };
  }
  if (action.type === "move") {
    return {
      id: eventId,
      type: "character.moved",
      actorId: context.characterId,
      from: context.location.id,
      to: action.to,
    };
  }
  throw new Error("NPC_ACTION_NOT_ALLOWED");
}

export function scriptedReply(
  run: RunSnapshot,
  character: CharacterDefinition,
  root: WorldEvent,
  relationships: RelationshipMap,
): {
  replyText: string;
  channel: "local" | "phone.call" | "phone.message";
  effects: Effect[];
} {
  const local = root.type === "player.spoke" && root.characterId === character.id;
  const remote = (root.type === "phone.used" || root.type === "item.device_used") &&
    root.action !== "search" && root.target === character.id;
  if (!local && !remote) throw new Error("INVALID_SCRIPTED_INTERACTION");
  const text = "text" in root ? root.text.trim().toLowerCase() : "";
  const config = character.scripted;
  const rule = config?.rules.find(({ conditions, keywords }) =>
    conditionsMatch(run, conditions, relationships) &&
    (keywords.length === 0 || keywords.some((kw) => text.includes(kw.toLowerCase()))),
  );
  return {
    channel: remote ? (root.action === "call" ? "phone.call" : "phone.message") : "local",
    effects: rule?.effects ?? [],
    replyText: rule?.reply ??
      (text.length === 0 || /^(你好|您好|在吗|hello|hi|嗨)/.test(text)
        ? (config?.greeting ?? "请问有什么需要？")
        : (config?.fallbackReply ?? config?.greeting ?? "请直接说明来意。")),
  };
}

export function conditionsMatch(
  snapshot: RunSnapshot,
  conditions: Condition[],
  relationships?: Record<string, { trust: number; suspicion: number }>,
): boolean {
  return conditions.every((condition) => {
    switch (condition.type) {
      case "flag":
        return (snapshot.flags[condition.id] ?? false) === condition.equals;
      case "location":
        return (
          (condition.characterId === "player"
            ? snapshot.currentLocationId
            : snapshot.characterLocations[condition.characterId]) === condition.locationId
        );
      case "item_holder": {
        const holder = snapshot.itemHolders[condition.itemId];
        return holder?.type === condition.holderType && holder.id === condition.holderId;
      }
      case "relationship": {
        const rel = relationships?.[condition.characterId] ?? {
          trust: 0,
          suspicion: 0,
        };
        const value = rel[condition.metric];
        if (condition.min !== undefined && value < condition.min) return false;
        if (condition.max !== undefined && value > condition.max) return false;
        return true;
      }
      default:
        return false;
    }
  });
}

export function applyEffects(_snapshot: RunSnapshot, effects: Effect[]): StateMutation[] {
  const mutations: StateMutation[] = [];
  for (const effect of effects) {
    switch (effect.type) {
      case "set_flag":
        mutations.push({ type: "set_flag", id: effect.id, value: effect.value });
        break;
      case "move_character":
        mutations.push({
          type: "move_character",
          characterId: effect.characterId,
          locationId: effect.locationId,
        });
        break;
      case "transfer_item":
        mutations.push({
          type: "transfer_item",
          itemId: effect.itemId,
          to: effect.to,
        });
        break;
      case "reveal_location":
        mutations.push({ type: "reveal_location", locationId: effect.locationId });
        break;
      case "advance_phase":
        mutations.push({ type: "advance_phase", phaseId: effect.phaseId });
        break;
      case "reach_ending":
        mutations.push({ type: "reach_ending", endingId: effect.endingId });
        break;
      default:
        return [];
    }
  }
  return mutations;
}
