import { expect, test } from "bun:test";

import {
  PhoneIndexSchema,
  ProtagonistSchema,
  WorldIndexSchema,
} from "../../src/story/schema";

const protagonist = {
  id: "player",
  name: "沈砚",
  background: "受失踪者家属委托，独自来到雾村调查。",
  abilities: ["现场观察", "基础取证"],
  relationships: [],
};

test("the protagonist schema reserves the player identity", () => {
  expect(ProtagonistSchema.safeParse(protagonist).success).toBe(true);
  expect(
    ProtagonistSchema.safeParse({ ...protagonist, id: "hero" }).success,
  ).toBe(false);
});

test("map reveal conditions and phone history default to disabled lists", () => {
  expect(
    WorldIndexSchema.parse({ locations: [] }).formalMapConditions,
  ).toEqual([]);
  expect(
    PhoneIndexSchema.parse({ browser: false, contacts: [], pages: [] })
      .history,
  ).toBe(false);
});
