import { useEffect, useState, type FormEvent } from "react";

import type { ItemDeviceView, PlayerAction } from "../../src/contracts";
import type { DraftFor } from "./useMessageDrafts";

export function ItemDevicePanel({
  device,
  disabled,
  onAction,
  draftFor,
}: {
  device: ItemDeviceView;
  disabled: boolean;
  onAction: (action: PlayerAction) => void;
  draftFor: DraftFor;
}) {
  const [query, setQuery] = useState("");
  const [messageTo, setMessageTo] = useState<string>();
  const [openPage, setOpenPage] = useState<string>();

  const contacts = device.communicator?.contacts ?? [];
  const contact = contacts.find(({ id }) => id === messageTo);

  const draft = contact && draftFor(contact.id);
  const message = draft?.value ?? "";

  useEffect(() => {
    if (messageTo && !contact?.actions.includes("message")) {
      setMessageTo(undefined);
    }
  }, [contact, messageTo]);

  function search(event: FormEvent): void {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    onAction({ type: "item.search", itemId: device.itemId, query: trimmed });
  }

  function send(event: FormEvent): void {
    event.preventDefault();
    const trimmed = message.trim();
    if (!contact || !trimmed) return;
    onAction({
      type: "item.communicate",
      itemId: device.itemId,
      characterId: contact.id,
      mode: "message",
      text: trimmed,
    });
  }

  return (
    <div className="phone-panels">
      {device.communicator && (
        <section>
          <h2>{device.communicator.label}</h2>
          {contacts.length === 0 ? (
            <p>没有可联络对象。</p>
          ) : (
            contacts.map((item) => (
              <div className="item" key={item.id}>
                <h3>{item.name}</h3>
                {item.actions.includes("call") && (
                  <button
                    type="button"
                    data-turn-action
                    disabled={disabled}
                    onClick={() =>
                      onAction({
                        type: "item.communicate",
                        itemId: device.itemId,
                        characterId: item.id,
                        mode: "call",
                      })
                    }
                  >
                    {item.callLabel ?? `呼叫${item.name}`}
                  </button>
                )}
                {item.actions.includes("message") && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => setMessageTo(item.id)}
                  >
                    {item.messageLabel ?? `给${item.name}传讯`}
                  </button>
                )}
              </div>
            ))
          )}
          {contact && draft && (
            <form onSubmit={send}>
              <label>
                给{contact.name}的消息
                <textarea
                  value={message}
                  disabled={disabled}
                  onChange={(event) => draft.set(event.target.value)}
                />
              </label>
              <button
                type="submit"
                data-turn-action
                disabled={disabled || message.trim().length === 0}
              >
                发送给{contact.name}
              </button>
            </form>
          )}
        </section>
      )}

      {device.archive && (
        <section>
          <h2>{device.archive.label}</h2>
          <form role="search" onSubmit={search}>
            <label>
              检索资料
              <input
                type="search"
                value={query}
                disabled={disabled}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <button
              type="submit"
              data-turn-action
              disabled={disabled || query.trim().length === 0}
            >
              搜索
            </button>
          </form>
          {device.archive.discoveredPages.map((page) => (
            <article key={page.id}>
              <h3>{page.title}</h3>
              <p>{page.snippet}</p>
              <button
                type="button"
                onClick={() =>
                  setOpenPage((current) =>
                    current === page.id ? undefined : page.id,
                  )
                }
              >
                {openPage === page.id ? "关闭" : "打开"}
                {page.title}
              </button>
              {openPage === page.id && <p>{page.body}</p>}
            </article>
          ))}
        </section>
      )}

      {device.communicator?.history && (
        <section>
          <h2>联络记录</h2>
          {device.communicator.history.length === 0 ? (
            <p>还没有联络记录。</p>
          ) : (
            <ol>
              {device.communicator.history.flatMap((entry) => {
                const item = contacts.find(({ id }) => id === entry.contactId);
                return item
                  ? [
                      <li key={`${entry.turn}:${entry.contactId}:${entry.action}`}>
                        <h3>
                          {item.name} · {entry.action === "call" ? "通话" : "讯息"}
                        </h3>
                        <p>回合 {entry.turn}</p>
                        {entry.text !== undefined && <p>你：{entry.text}</p>}
                        {entry.reply !== undefined && (
                          <p>
                            {item.name}：{entry.reply}
                          </p>
                        )}
                      </li>,
                    ]
                  : [];
              })}
            </ol>
          )}
        </section>
      )}
    </div>
  );
}
