import type {
  GameView,
  ItemDeviceView,
  PhoneView,
  PlayerAction,
} from "../../src/contracts";

export interface TurnEnvelope {
  runId: string;
  requestId: string;
  expectedTurn: number;
  action: PlayerAction;
}

export type RestartRequest =
  | { mode: "current"; expectedRunId: string }
  | { mode: "upgrade" };

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
  }
}

async function read<T>(response: Response): Promise<T> {
  if (response.ok) return response.json() as Promise<T>;
  const body = await response.json().catch(() => null);
  const code =
    body &&
    typeof body === "object" &&
    "error" in body &&
    typeof body.error === "string"
      ? body.error
      : "REQUEST_FAILED";
  throw new ApiError(code, response.status);
}

export function createApi(installationId: string) {
  const headers = { "x-installation-id": installationId };
  return {
    load: () => fetch("/api/game", { headers }).then(read<GameView>),
    phone: (runId: string) =>
      fetch(`/api/game/phone?runId=${encodeURIComponent(runId)}`, {
        headers,
      }).then(read<PhoneView>),
    itemDevice: (runId: string, itemId: string) =>
      fetch(
        `/api/game/item?runId=${encodeURIComponent(runId)}&itemId=${encodeURIComponent(itemId)}`,
        { headers },
      ).then(read<ItemDeviceView>),
    envelope: (
      runId: string,
      expectedTurn: number,
      action: PlayerAction,
    ): TurnEnvelope => ({
      runId,
      requestId: crypto.randomUUID(),
      expectedTurn,
      action,
    }),
    turn: (envelope: TurnEnvelope) =>
      fetch("/api/game/turn", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(envelope),
      }).then(read<GameView>),
    restart: (request: RestartRequest) =>
      fetch("/api/game/restart", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(request),
      }).then(read<GameView>),
  };
}

export type GameApi = ReturnType<typeof createApi>;
