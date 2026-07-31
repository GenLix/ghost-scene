import { useEffect, useState, type FormEvent } from "react";

import type { GameView } from "../../src/contracts";

interface GuessMap {
  nodes: Array<{ id: string; name: string }>;
  edges: Array<[string, string]>;
}

const emptyMap = (): GuessMap => ({ nodes: [], edges: [] });

function readMap(runId: string): GuessMap {
  try {
    const value = JSON.parse(
      localStorage.getItem(`ghost.mapGuesses.${runId}`) ?? "null",
    );
    if (!value || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
      return emptyMap();
    }
    const nodes: GuessMap["nodes"] = value.nodes.filter(
      (node: unknown): node is { id: string; name: string } =>
        typeof node === "object" &&
        node !== null &&
        "id" in node &&
        typeof node.id === "string" &&
        node.id.startsWith("guess:") &&
        "name" in node &&
        typeof node.name === "string" &&
        node.name.trim() !== "",
    );
    const ids = new Set(nodes.map(({ id }) => id));
    const edges = value.edges.filter(
      (edge: unknown): edge is [string, string] =>
        Array.isArray(edge) &&
        edge.length === 2 &&
        typeof edge[0] === "string" &&
        typeof edge[1] === "string" &&
        edge[0] !== edge[1] &&
        ids.has(edge[0]) &&
        ids.has(edge[1]),
    );
    return { nodes, edges };
  } catch {
    return emptyMap();
  }
}

export function MapPanel({
  runId,
  confirmed,
  active,
  storyTitle,
}: {
  runId: string;
  confirmed: GameView["confirmedMap"];
  active: boolean;
  storyTitle: string;
}) {
  const [guesses, setGuesses] = useState(() => readMap(runId));
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState<string>();
  const [rename, setRename] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem(
        `ghost.mapGuesses.${runId}`,
        JSON.stringify(guesses),
      );
    } catch {
      // The in-memory map remains usable when storage is unavailable.
    }
  }, [guesses, runId]);

  const names = new Map(guesses.nodes.map((node) => [node.id, node.name]));
  const confirmedNames = new Map(
    confirmed.nodes.map((node) => [node.id, node.name]),
  );

  function add(event: FormEvent): void {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setGuesses((current) => ({
      ...current,
      nodes: [
        ...current.nodes,
        { id: `guess:${crypto.randomUUID()}`, name: trimmed },
      ],
    }));
    setName("");
    setAdding(false);
  }

  function saveRename(event: FormEvent): void {
    event.preventDefault();
    const trimmed = rename.trim();
    if (!renaming || !trimmed) return;
    setGuesses((current) => ({
      ...current,
      nodes: current.nodes.map((node) =>
        node.id === renaming ? { ...node, name: trimmed } : node,
      ),
    }));
    setRenaming(undefined);
    setRename("");
  }

  function connect(event: FormEvent): void {
    event.preventDefault();
    if (!from || !to || from === to) return;
    const edge = [from, to].sort() as [string, string];
    setGuesses((current) => ({
      ...current,
      edges: current.edges.some(
        ([left, right]) => left === edge[0] && right === edge[1],
      )
        ? current.edges
        : [...current.edges, edge],
    }));
  }

  function remove(id: string): void {
    setGuesses((current) => ({
      nodes: current.nodes.filter((node) => node.id !== id),
      edges: current.edges.filter((edge) => !edge.includes(id)),
    }));
    if (from === id) setFrom("");
    if (to === id) setTo("");
  }

  return (
    <div className="map-panels">
      <section aria-labelledby="confirmed-map-title">
        <h2 id="confirmed-map-title">确认地图</h2>
        <p>服务器确认，只读</p>
        {active && confirmed.image && (
          <img
            src={confirmed.image}
            alt={`${storyTitle}地图`}
            className="formal-map-image"
          />
        )}
        <ul>
          {confirmed.nodes.map((node) => (
            <li key={node.id}>{node.name}</li>
          ))}
        </ul>
        <ul aria-label="确认路线">
          {confirmed.edges.map(([left, right]) => (
            <li key={`${left}:${right}`}>
              {confirmedNames.get(left)} ↔ {confirmedNames.get(right)}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="speculative-map-title">
        <h2 id="speculative-map-title">推测地图</h2>
        <p>仅保存在此浏览器</p>
        {guesses.nodes.length === 0 ? (
          <p>还没有推测地点</p>
        ) : (
          <ul className="guess-list">
            {guesses.nodes.map((node) => (
              <li key={node.id}>
                {renaming === node.id ? (
                  <form onSubmit={saveRename}>
                    <label>
                      新地点名称
                      <input
                        value={rename}
                        onChange={(event) => setRename(event.target.value)}
                      />
                    </label>
                    <button type="submit">保存重命名</button>
                  </form>
                ) : (
                  <>
                    <span>{node.name}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setRenaming(node.id);
                        setRename(node.name);
                      }}
                    >
                      重命名{node.name}
                    </button>
                    <button type="button" onClick={() => remove(node.id)}>
                      删除{node.name}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}

        {adding ? (
          <form onSubmit={add}>
            <label>
              地点名称
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <button type="submit">保存地点</button>
          </form>
        ) : (
          <button type="button" onClick={() => setAdding(true)}>
            添加推测地点
          </button>
        )}

        {guesses.nodes.length >= 2 && (
          <form onSubmit={connect}>
            <label>
              推测连线起点
              <select
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              >
                <option value="">请选择</option>
                {guesses.nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              推测连线终点
              <select
                value={to}
                onChange={(event) => setTo(event.target.value)}
              >
                <option value="">请选择</option>
                {guesses.nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit">连接推测地点</button>
          </form>
        )}
        <ul aria-label="推测路线">
          {guesses.edges.map(([left, right]) => (
            <li key={`${left}:${right}`}>
              {names.get(left)} ↔ {names.get(right)}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
