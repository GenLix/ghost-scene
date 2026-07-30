import { expect, test } from "bun:test";

import { handle } from "../src/server";

test("health route returns an ok response", async () => {
  const response = handle(new Request("http://localhost/api/health"));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});
