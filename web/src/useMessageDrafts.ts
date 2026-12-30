import { useState } from "react";

import type { PlayerAction } from "../../src/contracts";

type Channel = "talk" | "phone.message" | "item.communicate";
export type DraftFor = (recipient: string) => {
  value: string;
  set: (value: string) => void;
};

export function useMessageDrafts() {
  const [drafts, setDrafts] = useState(new Map<string, string>());

  function forChannel(channel: Channel, itemId?: string): DraftFor {
    return (recipient) => {
      const key = JSON.stringify([channel, itemId, recipient]);
      return {
        value: drafts.get(key) ?? "",
        set(value) {
          setDrafts((previous) => {
            const next = new Map(previous);
            if (value) next.set(key, value);
            else next.delete(key);
            return next;
          });
        },
      };
    };
  }

  function sent(action: PlayerAction) {
    if (action.type === "talk" || action.type === "phone.message") {
      forChannel(action.type)(action.characterId).set("");
    } else if (action.type === "item.communicate" && action.mode === "message") {
      forChannel(action.type, action.itemId)(action.characterId).set("");
    }
  }

  return { forChannel, sent, reset: () => setDrafts(new Map()) };
}
