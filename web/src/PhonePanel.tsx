import { useEffect, useState, type FormEvent } from "react";

import type { GameView, PlayerAction } from "../../src/contracts";

export function PhonePanel({
  phone,
  disabled,
  onAction,
}: {
  phone: NonNullable<GameView["phone"]>;
  disabled: boolean;
  onAction: (action: PlayerAction) => void;
}) {
  const [query, setQuery] = useState("");
  const [messageTo, setMessageTo] = useState<string>();
  const [message, setMessage] = useState("");
  const [openPage, setOpenPage] = useState<string>();
  const contact = phone.contacts.find(({ id }) => id === messageTo);

  useEffect(() => {
    if (messageTo && !contact?.actions.includes("message")) {
      setMessageTo(undefined);
    }
  }, [contact, messageTo]);

  function search(event: FormEvent): void {
    event.preventDefault();
    onAction({ type: "phone.search", query });
  }

  function send(event: FormEvent): void {
    event.preventDefault();
    if (!contact) return;
    onAction({
      type: "phone.message",
      characterId: contact.id,
      text: message,
    });
  }

  return (
    <div className="phone-panels">
      <section>
        <h2>联系人</h2>
        {phone.contacts.length === 0 ? (
          <p>没有可用联系人。</p>
        ) : (
          phone.contacts.map((item) => (
            <div className="item" key={item.id}>
              <h3>{item.name}</h3>
              {item.actions.includes("call") && (
                <button
                  type="button"
                  data-turn-action
                  disabled={disabled}
                  onClick={() =>
                    onAction({
                      type: "phone.call",
                      characterId: item.id,
                    })
                  }
                >
                  呼叫{item.name}
                </button>
              )}
              {item.actions.includes("message") && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setMessageTo(item.id)}
                >
                  给{item.name}发消息
                </button>
              )}
            </div>
          ))
        )}
        {contact && (
          <form onSubmit={send}>
            <label>
              给{contact.name}的消息
              <textarea
                value={message}
                disabled={disabled}
                onChange={(event) => setMessage(event.target.value)}
              />
            </label>
            <button type="submit" data-turn-action disabled={disabled}>
              发送给{contact.name}
            </button>
          </form>
        )}
      </section>

      {phone.browser && (
        <section>
          <h2>浏览器</h2>
          <form role="search" onSubmit={search}>
            <label>
              手机搜索
              <input
                type="search"
                value={query}
                disabled={disabled}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <button type="submit" data-turn-action disabled={disabled}>
              搜索
            </button>
          </form>
          {phone.discoveredPages.map((page) => (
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
    </div>
  );
}
