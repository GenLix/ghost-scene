import type {
  PlayerAction,
  RunSnapshot,
  StateMutation,
  ValidationResult,
  WorldEvent,
} from "../contracts";
import type {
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
  inventoryItemIds: Set<string>;
  visibleItemIds: Set<string>;
  itemDefinitions: Map<string, ItemDefinition>;
  phone?: {
    browser: boolean;
    callableCharacterIds: Set<string>;
    messageableCharacterIds: Set<string>;
  };
}

const valid: ValidationResult = { ok: true };

function invalid(code: string): ValidationResult {
  return { ok: false, code };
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
      return context.presentCharacterIds.has(action.characterId)
        ? valid
        : invalid("CHARACTER_NOT_PRESENT");
    case "inspect":
      return action.targetId === context.currentLocation.id ||
        context.presentCharacterIds.has(action.targetId) ||
        context.inventoryItemIds.has(action.targetId) ||
        context.visibleItemIds.has(action.targetId)
        ? valid
        : invalid("TARGET_NOT_ACCESSIBLE");
    case "take": {
      if (!context.visibleItemIds.has(action.itemId)) return invalid("ITEM_NOT_VISIBLE");
      return context.itemDefinitions.get(action.itemId)?.actions.includes("take")
        ? valid
        : invalid("ITEM_NOT_TAKEABLE");
    }
    case "drop": {
      if (!context.inventoryItemIds.has(action.itemId)) {
        return invalid("ITEM_NOT_IN_INVENTORY");
      }
      return context.itemDefinitions.get(action.itemId)?.actions.includes("drop")
        ? valid
        : invalid("ITEM_NOT_DROPPABLE");
    }
    case "use": {
      if (!context.inventoryItemIds.has(action.itemId)) {
        return invalid("ITEM_NOT_IN_INVENTORY");
      }
      const item = context.itemDefinitions.get(action.itemId);
      if (!item?.actions.includes("use")) return invalid("ITEM_NOT_USABLE");
      return item.useTargets === undefined
        ? action.targetId === undefined
          ? valid
          : invalid("USE_TARGET_NOT_AUTHORED")
        : action.targetId !== undefined && item.useTargets.includes(action.targetId)
          ? valid
          : invalid("USE_TARGET_NOT_AUTHORED");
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
      return context.phone.messageableCharacterIds.has(action.characterId)
        ? valid
        : invalid("CHARACTER_NOT_MESSAGEABLE");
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
  }
}

export function conditionsMatch(snapshot: RunSnapshot, conditions: Condition[]): boolean {
  return conditions.every((condition) => {
    switch (condition.type) {
      case "flag":
        return (snapshot.flags[condition.id] ?? false) === condition.equals;
      case "location":
        return (
          (condition.characterId === "player"
            ? snapshot.currentLocationId
            : snapshot.characterLocations?.[condition.characterId]) === condition.locationId
        );
      case "item_holder": {
        const holder = snapshot.itemHolders?.[condition.itemId];
        return holder?.type === condition.holderType && holder.id === condition.holderId;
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
