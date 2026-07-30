import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  use: { baseURL: "http://127.0.0.1:8791" },
  webServer: {
    command: "bun tests/e2e/server.ts",
    url: "http://127.0.0.1:8791/api/health",
    reuseExistingServer: false,
  },
});
