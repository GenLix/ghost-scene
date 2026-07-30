import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { createApi } from "./api";
import "./styles.css";

const storageKey = "ghost.installationId";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function installationId(): string {
  let existing: string | null = null;
  try {
    existing = localStorage.getItem(storageKey);
  } catch {
    // Storage is optional; the in-memory ID still supports this session.
  }
  if (existing && uuid.test(existing)) return existing;
  const created = crypto.randomUUID();
  try {
    localStorage.setItem(storageKey, created);
  } catch {
    // Storage is optional; the in-memory ID still supports this session.
  }
  return created;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={createApi(installationId())} />
  </StrictMode>,
);
