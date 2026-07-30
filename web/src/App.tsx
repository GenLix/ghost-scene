import { useEffect, useRef, useState, type FormEvent } from "react";

import type { GameView, PlayerAction } from "../../src/contracts";
import type { GameApi, TurnEnvelope } from "./api";

function TurnButton({
  children,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-turn-action
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function App({ api }: { api: GameApi }) {
  const [view, setView] = useState<GameView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<TurnEnvelope>();
  const [talkingTo, setTalkingTo] = useState<string>();
  const [draft, setDraft] = useState("");
  const locked = useRef(false);
  const sceneHeading = useRef<HTMLHeadingElement>(null);
  const previousScene = useRef<string | undefined>(undefined);

  useEffect(() => {
    api
      .load()
      .then(setView)
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "REQUEST_FAILED"),
      );
  }, [api]);

  useEffect(() => {
    if (
      view &&
      previousScene.current !== undefined &&
      previousScene.current !== view.scene.id
    ) {
      sceneHeading.current?.focus();
    }
    previousScene.current = view?.scene.id;
  }, [view]);

  async function submitEnvelope(envelope: TurnEnvelope): Promise<void> {
    if (
      locked.current ||
      view?.ending ||
      (retry !== undefined && retry.requestId !== envelope.requestId)
    ) {
      return;
    }
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setView(await api.turn(envelope));
      setRetry(undefined);
      setDraft("");
    } catch (reason) {
      setRetry(envelope);
      setError(reason instanceof Error ? reason.message : "REQUEST_FAILED");
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  function submit(action: PlayerAction): void {
    if (locked.current || retry || view?.ending) return;
    void submitEnvelope(api.envelope(action));
  }

  async function restart(): Promise<void> {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setView(await api.restart());
      setRetry(undefined);
      setTalkingTo(undefined);
      setDraft("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "REQUEST_FAILED");
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  if (!view) {
    return (
      <main className="loading-shell">
        {error ? (
          <div role="alert">
            无法载入游戏：{error}
            <button type="button" onClick={() => location.reload()}>
              重新载入
            </button>
          </div>
        ) : (
          <p role="status">正在载入雾中的世界…</p>
        )}
      </main>
    );
  }

  const selected = view.presentCharacters.find(
    ({ id }) => id === talkingTo,
  );
  const ordinaryDisabled = busy || retry !== undefined || Boolean(view.ending);
  const inspect = (targetId: string) =>
    submit({ type: "inspect", targetId });
  const talk = (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    submit({ type: "talk", characterId: selected.id, text: draft });
  };

  return (
    <main aria-busy={busy} className="game-shell">
      <header className="masthead">
        <p className="eyebrow">雾村调查记录</p>
        <p aria-label={`回合 ${view.turn}`}>回合 {view.turn}</p>
      </header>

      {error && (
        <div className="notice error" role="alert">
          行动未提交：{error}
          {retry && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void submitEnvelope(retry)}
            >
              重试
            </button>
          )}
        </div>
      )}
      {busy && (
        <p className="notice" role="status">
          正在推进故事…
        </p>
      )}

      <section className="scene-panel" aria-labelledby="scene-title">
        {view.scene.image && (
          <img
            src={view.scene.image}
            alt={view.scene.name}
            className="scene-image"
          />
        )}
        <h1 id="scene-title" ref={sceneHeading} tabIndex={-1}>
          {view.scene.name}
        </h1>
        <p>{view.scene.description}</p>
        {view.narrative.length > 0 && (
          <div className="narrative" aria-live="polite">
            {view.narrative.map((line, index) => (
              <p key={`${view.turn}:${index}`}>{line}</p>
            ))}
          </div>
        )}
        {view.ending && (
          <div className="ending">
            <p>故事已抵达结局</p>
            <h2>{view.ending.title}</h2>
          </div>
        )}
      </section>

      {!view.ending && (
        <aside className="action-rail" aria-label="可执行行动">
          <section>
            <h2>去向</h2>
            {view.exits.length === 0 ? (
              <p>当前没有可前往的地点</p>
            ) : (
              view.exits.map((exit) => (
                <TurnButton
                  key={exit.id}
                  disabled={ordinaryDisabled}
                  onClick={() => submit({ type: "move", to: exit.id })}
                >
                  前往{exit.name}
                </TurnButton>
              ))
            )}
            <TurnButton
              disabled={ordinaryDisabled}
              onClick={() => submit({ type: "wait" })}
            >
              等待
            </TurnButton>
            <TurnButton
              disabled={ordinaryDisabled}
              onClick={() => inspect(view.scene.id)}
            >
              查看{view.scene.name}
            </TurnButton>
          </section>

          <section>
            <h2>在场的人</h2>
            {view.presentCharacters.length === 0 ? (
              <p>这里没有其他人。</p>
            ) : (
              view.presentCharacters.map((character) => (
                <TurnButton
                  key={character.id}
                  disabled={ordinaryDisabled}
                  onClick={() => {
                    setTalkingTo(character.id);
                    requestAnimationFrame(() =>
                      document
                        .querySelector<HTMLInputElement>("#conversation")
                        ?.focus(),
                    );
                  }}
                >
                  与{character.name}交谈
                </TurnButton>
              ))
            )}
            {selected && (
              <form onSubmit={talk} className="conversation">
                <label htmlFor="conversation">对{selected.name}说</label>
                <textarea
                  id="conversation"
                  value={draft}
                  disabled={ordinaryDisabled}
                  onChange={(event) => setDraft(event.target.value)}
                />
                <button
                  type="submit"
                  data-turn-action
                  disabled={ordinaryDisabled}
                >
                  发送给{selected.name}
                </button>
              </form>
            )}
          </section>

          {view.visibleItems.length > 0 && (
            <section>
              <h2>眼前物品</h2>
              {view.visibleItems.map((item) => (
                <div className="item" key={item.id}>
                  <h3>{item.name}</h3>
                  {item.actions.includes("inspect") && (
                    <TurnButton
                      disabled={ordinaryDisabled}
                      onClick={() => inspect(item.id)}
                    >
                      查看{item.name}
                    </TurnButton>
                  )}
                  {item.actions.includes("take") && (
                    <TurnButton
                      disabled={ordinaryDisabled}
                      onClick={() => submit({ type: "take", itemId: item.id })}
                    >
                      拾取{item.name}
                    </TurnButton>
                  )}
                </div>
              ))}
            </section>
          )}

          {view.inventory.length > 0 && (
            <section>
              <h2>随身物品</h2>
              {view.inventory.map((item) => (
                <div className="item" key={item.id}>
                  <h3>{item.name}</h3>
                  {item.actions.includes("inspect") && (
                    <TurnButton
                      disabled={ordinaryDisabled}
                      onClick={() => inspect(item.id)}
                    >
                      查看{item.name}
                    </TurnButton>
                  )}
                  {item.actions.includes("drop") && (
                    <TurnButton
                      disabled={ordinaryDisabled}
                      onClick={() => submit({ type: "drop", itemId: item.id })}
                    >
                      丢下{item.name}
                    </TurnButton>
                  )}
                  {item.actions.includes("use") &&
                    (item.useTargets ? (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          const targetId = new FormData(event.currentTarget).get(
                            "target",
                          );
                          if (typeof targetId === "string") {
                            submit({ type: "use", itemId: item.id, targetId });
                          }
                        }}
                      >
                        <label>
                          {item.name}的使用目标
                          <select
                            name="target"
                            aria-label={`${item.name}的使用目标`}
                            disabled={ordinaryDisabled}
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
                          disabled={
                            ordinaryDisabled || item.useTargets.length === 0
                          }
                        >
                          使用{item.name}
                        </button>
                      </form>
                    ) : (
                      <TurnButton
                        disabled={ordinaryDisabled}
                        onClick={() => submit({ type: "use", itemId: item.id })}
                      >
                        使用{item.name}
                      </TurnButton>
                    ))}
                </div>
              ))}
            </section>
          )}
        </aside>
      )}

      <footer>
        <button type="button" disabled={busy} onClick={() => void restart()}>
          重新开始
        </button>
      </footer>
    </main>
  );
}
