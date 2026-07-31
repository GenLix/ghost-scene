import type { GameView, PhoneView, PlayerAction } from "../../src/contracts";

export interface TurnEnvelope {
  runId: string;
  requestId: string;
  action: PlayerAction;
}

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
    envelope: (runId: string, action: PlayerAction): TurnEnvelope => ({
      runId,
      requestId: crypto.randomUUID(),
      action,
    }),
    turn: (envelope: TurnEnvelope) =>
      fetch("/api/game/turn", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(envelope),
      }).then(read<GameView>),
    restart: () =>
      fetch("/api/game/restart", { method: "POST", headers }).then(
        read<GameView>,
      ),
  };
}

export type GameApi = ReturnType<typeof createApi>;
