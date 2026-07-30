import { useState } from "react";

const notebookKey = "ghost.notebook";

function readNotebook(): string {
  try {
    return localStorage.getItem(notebookKey) ?? "";
  } catch {
    return "";
  }
}

export function NotebookPanel() {
  const [text, setText] = useState(readNotebook);
  const [warning, setWarning] = useState(false);

  return (
    <section>
      <h2>调查笔记</h2>
      <label>
        调查笔记
        <textarea
          aria-label="调查笔记"
          value={text}
          onChange={(event) => {
            const value = event.target.value;
            setText(value);
            try {
              localStorage.setItem(notebookKey, value);
              setWarning(false);
            } catch {
              setWarning(true);
            }
          }}
        />
      </label>
      {warning && <p role="status">未能保存，当前编辑仍保留在本页。</p>}
    </section>
  );
}
