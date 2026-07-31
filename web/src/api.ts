import type { GameView, PlayerAction } from "../../src/contracts";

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

async function read(response: Response): Promise<GameView> {
  if (response.ok) return response.json() as Promise<GameView>;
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
    load: () => fetch("/api/game", { headers }).then(read),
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
      }).then(read),
    restart: () =>
      fetch("/api/game/restart", { method: "POST", headers }).then(read),
  };
}

export type GameApi = ReturnType<typeof createApi>;
