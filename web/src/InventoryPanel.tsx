import type { GameView, PlayerAction } from "../../src/contracts";

type ItemActions = {
  disabled: boolean;
  onAction: (action: PlayerAction) => void;
};

type Item = GameView["visibleItems"][number] | GameView["inventory"][number];

function ItemControls({ item, disabled, onAction }: ItemActions & { item: Item }) {
  const { id, name, useTargets } = item;
  return item.actions.map((action) => {
    if (action === "use" && useTargets) {
      return (
        <form
          key={action}
          onSubmit={(event) => {
            event.preventDefault();
            const targetId = new FormData(event.currentTarget).get("target");
            if (typeof targetId === "string") {
              onAction({ type: "use", itemId: id, targetId });
            }
          }}
        >
          <label>
            {name}的使用目标
            <select name="target" aria-label={`${name}的使用目标`} disabled={disabled}>
              {useTargets.map((target) => (
                <option key={target.id} value={target.id}>
                  {target.name}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" data-turn-action disabled={disabled || useTargets.length === 0}>
            使用{name}
          </button>
        </form>
      );
    }

    const labels = { inspect: "查看", take: "拾取", drop: "丢下", use: "使用" };
    return (
      <button
        key={action}
        type="button"
        data-turn-action
        disabled={disabled}
        onClick={() => onAction(action === "inspect"
          ? { type: "inspect", targetId: id }
          : { type: action, itemId: id })}
      >
        {labels[action]}{name}
      </button>
    );
  });
}

export function VisibleItems({
  visibleItems,
  ...controls
}: ItemActions & Pick<GameView, "visibleItems">) {
  return (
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
            <ItemControls item={item} {...controls} />
          </div>
        ))
      )}
    </section>
  );
}

export function InventoryPanel({
  visibleItems,
  inventory,
  onOpenDevice,
  activeDeviceId,
  ...controls
}: ItemActions & Pick<GameView, "visibleItems" | "inventory"> & {
  onOpenDevice?: (itemId: string) => void;
  activeDeviceId?: string;
}) {
  return (
    <div className="inventory-panels">
      <VisibleItems visibleItems={visibleItems} {...controls} />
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
                  disabled={controls.disabled}
                  onClick={() => onOpenDevice(item.id)}
                >
                  {activeDeviceId === item.id ? "收起" : "打开"}
                  {item.deviceCapabilities.communicator ??
                    item.deviceCapabilities.archive ??
                    item.name}
                </button>
              )}
              <ItemControls item={item} {...controls} />
            </div>
          ))
        )}
      </section>
    </div>
  );
}
