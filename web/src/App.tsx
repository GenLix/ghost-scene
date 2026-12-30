import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import type {
  GameView,
  ItemDeviceView,
  PhoneView,
  PlayerAction,
} from "../../src/contracts";
import { ApiError, type GameApi, type TurnEnvelope } from "./api";
import { formatErrorMessage } from "./errors";
import { InventoryPanel, VisibleItems } from "./InventoryPanel";
import { ItemDevicePanel } from "./ItemDevicePanel";
import { MapPanel } from "./MapPanel";
import { NotebookPanel } from "./NotebookPanel";
import { PhonePanel } from "./PhonePanel";
import { useMessageDrafts } from "./useMessageDrafts";

type TabId = "scene" | "map" | "inventory" | "phone" | "notebook";

function clearAllMapGuesses(): void {
  try {
    const keys = Array.from(
      { length: localStorage.length },
      (_, index) => localStorage.key(index),
    ).filter(
      (key): key is string =>
        key?.startsWith("ghost.mapGuesses.") ?? false,
    );
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // A storage failure must not hide the authoritative restarted view.
  }
}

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
  const [storyMismatch, setStoryMismatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<TurnEnvelope>();
  const [talkingTo, setTalkingTo] = useState<string>();
  const drafts = useMessageDrafts();
  const [activeTab, setActiveTab] = useState<TabId>("scene");
  const [phone, setPhone] = useState<PhoneView>();
  const [phoneLoading, setPhoneLoading] = useState(false);
  const [phoneError, setPhoneError] = useState<string>();
  const [activeDeviceId, setActiveDeviceId] = useState<string>();
  const [itemDevice, setItemDevice] = useState<ItemDeviceView>();
  const [deviceLoading, setDeviceLoading] = useState(false);
  const [deviceError, setDeviceError] = useState<string>();
  const locked = useRef(false);
  const phoneRequest = useRef(0);
  const deviceRequest = useRef(0);
  const sceneHeading = useRef<HTMLHeadingElement>(null);
  const previousView = useRef<GameView | undefined>(undefined);
  const sceneResult = useRef<HTMLDivElement>(null);
  const tabResult = useRef<HTMLDivElement>(null);
  const turnError = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});

  function resetPhone(): void {
    phoneRequest.current += 1;
    setPhone(undefined);
    setPhoneLoading(false);
    setPhoneError(undefined);
  }

  function resetItemDevice(): void {
    deviceRequest.current += 1;
    setActiveDeviceId(undefined);
    setItemDevice(undefined);
    setDeviceLoading(false);
    setDeviceError(undefined);
  }

  async function loadItemDevice(runId: string, itemId: string): Promise<void> {
    const request = ++deviceRequest.current;
    setActiveDeviceId(itemId);
    setItemDevice((current) => current?.itemId === itemId ? current : undefined);
    setDeviceLoading(true);
    setDeviceError(undefined);
    try {
      const next = await api.itemDevice(runId, itemId);
      if (next.runId !== runId) throw new Error("RUN_MISMATCH");
      if (next.itemId !== itemId) throw new Error("ITEM_MISMATCH");
      if (deviceRequest.current === request) setItemDevice(next);
    } catch (reason) {
      if (deviceRequest.current === request) {
        setItemDevice(undefined);
        setDeviceError(
          reason instanceof Error ? reason.message : "REQUEST_FAILED",
        );
      }
    } finally {
      if (deviceRequest.current === request) setDeviceLoading(false);
    }
  }

  async function loadPhone(runId: string): Promise<void> {
    const request = ++phoneRequest.current;
    setPhoneLoading(true);
    setPhoneError(undefined);
    try {
      const next = await api.phone(runId);
      if (next.runId !== runId) throw new Error("RUN_MISMATCH");
      if (phoneRequest.current === request) setPhone(next);
    } catch (reason) {
      if (phoneRequest.current === request) {
        setPhone(undefined);
        setPhoneError(
          reason instanceof Error ? reason.message : "REQUEST_FAILED",
        );
      }
    } finally {
      if (phoneRequest.current === request) setPhoneLoading(false);
    }
  }

  useEffect(() => {
    api
      .load()
      .then((next) => {
        setView(next);
        setStoryMismatch(false);
      })
      .catch((reason: unknown) => {
        setStoryMismatch(
          reason instanceof ApiError &&
            reason.status === 409 &&
            reason.code === "STORY_MISMATCH",
        );
        setError(reason instanceof Error ? reason.message : "REQUEST_FAILED");
      });
  }, [api]);

  useEffect(() => {
    const previous = previousView.current;
    previousView.current = view;
    if (!view || !previous) return;
    if (error) return;
    if (activeTab === "scene" && previous.scene.id !== view.scene.id) {
      sceneHeading.current?.focus();
    } else if (previous.runId === view.runId && previous.turn < view.turn) {
      const result = activeTab === "scene" ? sceneResult.current : tabResult.current;
      result?.scrollIntoView({ block: "nearest" });
    }
  }, [activeTab, view, error]);

  useEffect(() => {
    if (error) turnError.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  useEffect(() => {
    if (view) document.title = view.story.title;
  }, [view?.story.title]);

  useEffect(() => {
    if (activeTab === "phone" && !view?.phone) resetPhone();
    else if (activeTab === "inventory" && view?.inventoryEnabled === false) resetItemDevice();
    else return;
    setActiveTab("scene");
    requestAnimationFrame(() => tabRefs.current.scene?.focus());
  }, [activeTab, view?.phone, view?.inventoryEnabled]);

  function syncTurnView(next: GameView, action?: PlayerAction): void {
    setView(next);
    setRetry(undefined);
    if (!next.phone) resetPhone();
    else if (action?.type.startsWith("phone.") || (!action && activeTab === "phone")) {
      void loadPhone(next.runId);
    }
    if (!activeDeviceId) return;
    if (!next.inventory.some((item) => item.id === activeDeviceId)) {
      resetItemDevice();
    } else if (
      !action ||
      ((action.type === "item.search" || action.type === "item.communicate") &&
        action.itemId === activeDeviceId)
    ) {
      void loadItemDevice(next.runId, activeDeviceId);
    }
  }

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
      const next = await api.turn(envelope);
      if (next.runId !== envelope.runId) throw new ApiError("RUN_MISMATCH", 409);
      syncTurnView(next, envelope.action);
      drafts.sent(envelope.action);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        setRetry(undefined);
        try {
          const latest = await api.load();
          if (latest.runId === envelope.runId) {
            syncTurnView(latest);
            setError(reason.code);
          } else {
            acceptAuthoritative(latest, envelope.runId);
          }
        } catch (reconcileReason) {
          setError(
            reconcileReason instanceof Error
              ? reconcileReason.message
              : "REQUEST_FAILED",
          );
        }
        return;
      }
      setRetry(
        reason instanceof ApiError &&
          [400, 413, 415, 422].includes(reason.status)
          ? undefined
          : envelope,
      );
      setError(reason instanceof Error ? reason.message : "REQUEST_FAILED");
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  function submit(action: PlayerAction): void {
    if (locked.current || retry || !view || view.ending) return;
    void submitEnvelope(api.envelope(view.runId, view.turn, action));
  }

  async function restart(upgradeStory = false): Promise<void> {
    if (locked.current || (!view && !upgradeStory)) return;
    const oldRunId = view?.runId;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      acceptAuthoritative(
        await api.restart(
          upgradeStory
            ? { mode: "upgrade" }
            : { mode: "current", expectedRunId: view!.runId },
        ),
        oldRunId,
        upgradeStory,
      );
    } catch (reason) {
      const message =
        reason instanceof Error ? reason.message : "REQUEST_FAILED";
      try {
        const reconciled = await api.load();
        if (
          upgradeStory ||
          (reason instanceof ApiError && reason.status === 409) ||
          reconciled.runId !== oldRunId
        ) {
          acceptAuthoritative(reconciled, oldRunId, upgradeStory);
          return;
        }
      } catch {
        // The original restart error is the actionable one.
      }
      setError(message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  function acceptAuthoritative(
    next: GameView,
    oldRunId?: string,
    clearEveryMap = false,
  ): void {
    resetPhone();
    resetItemDevice();
    setView(next);
    setActiveTab("scene");
    if (clearEveryMap) {
      clearAllMapGuesses();
    } else if (oldRunId !== undefined && next.runId !== oldRunId) {
      try {
        localStorage.removeItem(`ghost.mapGuesses.${oldRunId}`);
      } catch {
        // A storage failure must not hide the authoritative restarted view.
      }
    }
    setRetry(undefined);
    setTalkingTo(undefined);
    drafts.reset();
    setError(undefined);
    setStoryMismatch(false);
  }

  if (!view) {
    return (
      <main className="loading-shell" aria-busy={busy}>
        {error ? (
          <div role="alert">
            无法载入游戏：{formatErrorMessage(error)}
            <button type="button" onClick={() => location.reload()}>
              重新载入
            </button>
            {storyMismatch && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void restart(true)}
              >
                使用当前故事版本重新开始
              </button>
            )}
          </div>
        ) : (
          <p role="status">正在载入故事…</p>
        )}
      </main>
    );
  }

  const selected = view.presentCharacters.find(
    ({ id }) => id === talkingTo,
  );
  const draft = selected && drafts.forChannel("talk")(selected.id);
  const ordinaryDisabled = busy || retry !== undefined || Boolean(view.ending);
  const inspect = (targetId: string) =>
    submit({ type: "inspect", targetId });
  const talk = (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !draft?.value.trim()) return;
    submit({ type: "talk", characterId: selected.id, text: draft.value });
  };
  const tabs: Array<{ id: TabId; label: string }> = [
    { id: "scene", label: "场景" },
    { id: "map", label: "地图" },
    ...(view.inventoryEnabled === false
      ? []
      : [{ id: "inventory" as const, label: "背包" }]),
    ...(view.phone ? [{ id: "phone" as const, label: "手机" }] : []),
    { id: "notebook", label: "笔记" },
  ];

  function activateTab(id: TabId, focus = false): void {
    setActiveTab(id);
    if (id === "phone" && view?.phone) void loadPhone(view.runId);
    if (focus) requestAnimationFrame(() => tabRefs.current[id]?.focus());
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>): void {
    const index = tabs.findIndex(({ id }) => id === activeTab);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") {
      next = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    activateTab(tabs[next]!.id, true);
  }

  return (
    <main aria-busy={busy} className="game-shell">
      <header className="masthead">
        <p className="eyebrow">{view.story.title}</p>
        <p aria-label={`回合 ${view.turn}`}>
          回合 {view.turn}
          {view.timeOfDay ? ` · ${view.timeOfDay}` : ""}
        </p>
      </header>

      {error && (
        <div ref={turnError} className="notice error" role="alert">
          行动未提交：{formatErrorMessage(error)}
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
      {activeTab !== "scene" && view.narrative.length > 0 && (
        <div ref={tabResult} className="notice turn-feedback" aria-live="polite">
          {view.narrative.map((line, index) => (
            <p key={`feedback:${view.turn}:${index}`}>{line}</p>
          ))}
        </div>
      )}

      <div className="tabs" role="tablist" aria-label="游戏面板">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            ref={(element) => {
              tabRefs.current[tab.id] = element;
            }}
            id={`tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`panel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => activateTab(tab.id)}
            onKeyDown={navigateTabs}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div
        id="panel-scene"
        role="tabpanel"
        aria-labelledby="tab-scene"
        hidden={activeTab !== "scene"}
        className="workspace-panel scene-workspace"
      >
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
          {view.storyImages?.map((storyImage, index) => (
            <img
              key={`${index}:${storyImage.image}`}
              src={storyImage.image}
              alt={storyImage.alt}
              className="story-image"
            />
          ))}
          {view.narrative.length > 0 && (
            <div ref={sceneResult} className="narrative" aria-live="polite">
              {view.narrative.map((line, index) => (
                <p key={`${view.turn}:${index}`}>{line}</p>
              ))}
            </div>
          )}
          {view.recentHistory &&
            view.recentHistory.filter((entry) => entry.turn < view.turn).length >
              0 && (
              <details className="chronicle">
                <summary>过往叙事记录</summary>
                <ol>
                  {view.recentHistory
                    .filter((entry) => entry.turn < view.turn)
                    .map((entry) => (
                      <li key={`history:${entry.turn}`}>
                        <span className="chronicle-turn">回合 {entry.turn}</span>
                        {entry.narrative.map((line, index) => (
                          <p key={`history:${entry.turn}:${index}`}>{line}</p>
                        ))}
                      </li>
                    ))}
                </ol>
              </details>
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
                  <div className="present-character" key={character.id}>
                    {character.image && (
                      <img
                        src={character.image}
                        alt={character.name}
                        className="character-portrait"
                      />
                    )}
                    <div className="character-actions">
                      <TurnButton
                        disabled={ordinaryDisabled}
                        onClick={() => {
                          setTalkingTo(character.id);
                          requestAnimationFrame(() =>
                            document.querySelector<HTMLTextAreaElement>("#conversation")?.focus(),
                          );
                        }}
                      >
                        与{character.name}交谈
                      </TurnButton>
                      <TurnButton
                        disabled={ordinaryDisabled}
                        onClick={() => inspect(character.id)}
                      >
                        查看{character.name}
                      </TurnButton>
                    </div>
                    {character.mode === "scripted" && (
                      <span className="item-badge">功能</span>
                    )}
                  </div>
                ))
              )}
              {selected && draft && (
                <form onSubmit={talk} className="conversation">
                  <label htmlFor="conversation">对{selected.name}说</label>
                  <textarea
                    id="conversation"
                    value={draft.value}
                    disabled={ordinaryDisabled}
                    onChange={(event) => draft.set(event.target.value)}
                  />
                  <button
                    type="submit"
                    data-turn-action
                    disabled={ordinaryDisabled || !draft.value.trim()}
                  >
                    发送给{selected.name}
                  </button>
                </form>
              )}
            </section>
            {view.inventoryEnabled === false && view.visibleItems.length > 0 && (
              <VisibleItems
                visibleItems={view.visibleItems}
                disabled={ordinaryDisabled}
                onAction={submit}
              />
            )}
          </aside>
        )}
      </div>

      <div
        id="panel-map"
        role="tabpanel"
        aria-labelledby="tab-map"
        hidden={activeTab !== "map"}
        className="workspace-panel"
      >
        <MapPanel
          key={view.runId}
          runId={view.runId}
          confirmed={view.confirmedMap}
          currentLocationId={view.scene.id}
          active={activeTab === "map"}
          storyTitle={view.story.title}
        />
      </div>

      {view.inventoryEnabled !== false && (
        <div
          id="panel-inventory"
          role="tabpanel"
          aria-labelledby="tab-inventory"
          hidden={activeTab !== "inventory"}
          className="workspace-panel"
        >
          <InventoryPanel
            visibleItems={view.visibleItems}
            inventory={view.inventory}
            disabled={ordinaryDisabled}
            onAction={submit}
            activeDeviceId={activeDeviceId}
            onOpenDevice={(itemId) => {
              if (activeDeviceId === itemId) resetItemDevice();
              else void loadItemDevice(view.runId, itemId);
            }}
          />
          {activeDeviceId && (
            <div className="device-drawer">
              {deviceLoading && <p role="status">正在载入道具功能…</p>}
              {deviceError && (
                <div role="alert">
                  无法载入道具功能：{formatErrorMessage(deviceError)}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void loadItemDevice(view.runId, activeDeviceId)}
                  >
                    重试载入道具
                  </button>
                </div>
              )}
              {itemDevice && (
                <ItemDevicePanel
                  key={itemDevice.itemId}
                  device={itemDevice}
                  draftFor={drafts.forChannel("item.communicate", itemDevice.itemId)}
                  disabled={ordinaryDisabled || deviceLoading}
                  onAction={submit}
                />
              )}
            </div>
          )}
        </div>
      )}

      {view.phone && (
        <div
          id="panel-phone"
          role="tabpanel"
          aria-labelledby="tab-phone"
          hidden={activeTab !== "phone"}
          className="workspace-panel"
        >
          {phoneLoading && <p role="status">正在载入手机…</p>}
          {phoneError && (
            <div role="alert">
              无法载入手机：{formatErrorMessage(phoneError)}
              <button
                type="button"
                onClick={() => void loadPhone(view.runId)}
              >
                重试载入手机
              </button>
            </div>
          )}
          {phone && (
            <PhonePanel
              phone={phone}
              draftFor={drafts.forChannel("phone.message")}
              disabled={ordinaryDisabled || phoneLoading}
              onAction={submit}
            />
          )}
        </div>
      )}

      <div
        id="panel-notebook"
        role="tabpanel"
        aria-labelledby="tab-notebook"
        hidden={activeTab !== "notebook"}
        className="workspace-panel"
      >
        <NotebookPanel />
      </div>

      <footer>
        <button type="button" disabled={busy} onClick={() => void restart()}>
          重新开始
        </button>
      </footer>
    </main>
  );
}
