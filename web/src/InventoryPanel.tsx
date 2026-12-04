import type { FormEvent } from "react";

import type { GameView, PlayerAction } from "../../src/contracts";

export function InventoryPanel({
  visibleItems,
  inventory,
  disabled,
  onAction,
  onOpenDevice,
  activeDeviceId,
}: {
  visibleItems: GameView["visibleItems"];
  inventory: GameView["inventory"];
  disabled: boolean;
  onAction: (action: PlayerAction) => void;
  onOpenDevice?: (itemId: string) => void;
  activeDeviceId?: string;
}) {
  return (
    <div className="inventory-panels">
      <section>
        <h2>眼前物品（场景内）</h2>
        {visibleItems.length === 0 ? (
          <p>这里没有可见物品。</p>
        ) : (
          visibleItems.map((item) => (
            <div className="item" key={item.id}>
              <h3>
                {item.name}
                {item.placement === "scene" && (
                  <span className="item-badge">场景固定</span>
                )}
              </h3>
              {item.actions.includes("inspect") && (
                <button
                  type="button"
                  data-turn-action
                  disabled={disabled}
                  onClick={() =>
                    onAction({ type: "inspect", targetId: item.id })
                  }
                >
                  查看{item.name}
                </button>
              )}
              {item.actions.includes("take") && (
                <button
                  type="button"
                  data-turn-action
                  disabled={disabled}
                  onClick={() => onAction({ type: "take", itemId: item.id })}
                >
                  拾取{item.name}
                </button>
              )}
              {item.actions.includes("use") &&
                (item.useTargets ? (
                  <form
                    onSubmit={(event: FormEvent<HTMLFormElement>) => {
                      event.preventDefault();
                      const targetId = new FormData(event.currentTarget).get(
                        "target",
                      );
                      if (typeof targetId === "string") {
                        onAction({
                          type: "use",
                          itemId: item.id,
                          targetId,
                        });
                      }
                    }}
                  >
                    <label>
                      {item.name}的使用目标
                      <select
                        name="target"
                        aria-label={`${item.name}的使用目标`}
                        disabled={disabled}
                      >
                        {item.useTargets.map((target) => (
                          <option key={target.id} value={target.id}>
                            {target.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="submit"
                      data-turn-action
                      disabled={disabled || item.useTargets.length === 0}
                    >
                      使用{item.name}
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    data-turn-action
                    disabled={disabled}
                    onClick={() => onAction({ type: "use", itemId: item.id })}
                  >
                    使用{item.name}
                  </button>
                ))}
            </div>
          ))
        )}
      </section>

      <section>
        <h2>随身物品（玩家手上）</h2>
        {inventory.length === 0 ? (
          <p>背包是空的。</p>
        ) : (
          inventory.map((item) => (
            <div className="item" key={item.id}>
              <h3>{item.name}</h3>
              {item.deviceCapabilities && onOpenDevice && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onOpenDevice(item.id)}
                >
                  {activeDeviceId === item.id ? "收起" : "打开"}
                  {item.deviceCapabilities.communicator ??
                    item.deviceCapabilities.archive ??
                    item.name}
                </button>
              )}
              {item.actions.includes("inspect") && (
                <button
                  type="button"
                  data-turn-action
                  disabled={disabled}
                  onClick={() =>
                    onAction({ type: "inspect", targetId: item.id })
                  }
                >
                  查看{item.name}
                </button>
              )}
              {item.actions.includes("drop") && (
                <button
                  type="button"
                  data-turn-action
                  disabled={disabled}
                  onClick={() => onAction({ type: "drop", itemId: item.id })}
                >
                  丢下{item.name}
                </button>
              )}
              {item.actions.includes("use") &&
                (item.useTargets ? (
                  <form
                    onSubmit={(event: FormEvent<HTMLFormElement>) => {
                      event.preventDefault();
                      const targetId = new FormData(event.currentTarget).get(
                        "target",
                      );
                      if (typeof targetId === "string") {
                        onAction({
                          type: "use",
                          itemId: item.id,
                          targetId,
                        });
                      }
                    }}
                  >
                    <label>
                      {item.name}的使用目标
                      <select
                        name="target"
                        aria-label={`${item.name}的使用目标`}
                        disabled={disabled}
                      >
                        {item.useTargets.map((target) => (
                          <option key={target.id} value={target.id}>
                            {target.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="submit"
                      data-turn-action
                      disabled={disabled || item.useTargets.length === 0}
                    >
                      使用{item.name}
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    data-turn-action
                    disabled={disabled}
                    onClick={() => onAction({ type: "use", itemId: item.id })}
                  >
                    使用{item.name}
                  </button>
                ))}
            </div>
          ))
        )}
      </section>
    </div>
  );
}
