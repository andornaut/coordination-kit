import { describe, expect, it } from "vitest";

import { validateConfig } from "./config.ts";

const GAMES = {
  apps: {
    "delivery-kit": { path: "../delivery-kit" },
    dogs: {
      defaultRole: "tech",
      name: "Dogs",
      path: "../dogs",
      roles: ["art", "gameplay", "tech"],
    },
    "games-workspace": { path: "." },
  },
  coordinator: "games-workspace",
  schema: 2,
};

describe("validateConfig", () => {
  it("stores each app's roles as role keys and resolves the coordinator", () => {
    const config = validateConfig(GAMES);
    expect(config.apps.dogs).toEqual({
      defaultRole: "dogs/tech",
      name: "Dogs",
      path: "../dogs",
      roles: ["dogs/art", "dogs/gameplay", "dogs/tech"],
    });
    expect(config.apps["delivery-kit"]).toEqual({
      defaultRole: "delivery-kit",
      name: "delivery-kit",
      path: "../delivery-kit",
      roles: ["delivery-kit"],
    });
    expect(config.coordinator).toBe("games-workspace");
    expect(validateConfig({ ...GAMES, coordinator: "dogs" }).coordinator).toBe("dogs/tech");
  });

  it("keeps several roles without a default", () => {
    const apps = { duo: { path: ".", roles: ["a", "b"] } };
    expect(validateConfig({ apps, schema: 2 }).apps.duo!.defaultRole).toBeNull();
  });

  it.each([
    [{ ...GAMES, schema: 1 }, "/schema: must be 2"],
    [{ apps: { "Bad App": { path: "." } }, schema: 2 }, 'app ID "Bad App" contains whitespace'],
    [{ apps: { a: { path: ".", roles: ["x/y", "z"] } }, schema: 2 }, 'role "x/y" contains a slash'],
    [{ apps: { a: { path: ".", roles: ["solo"] } }, schema: 2 }, "at least two roles"],
    [
      { apps: { a: { defaultRole: "c", path: ".", roles: ["x", "y"] } }, schema: 2 },
      "must be one of the roles of a",
    ],
    [{ apps: { a: { defaultRole: "a", path: "." } }, schema: 2 }, "needs roles"],
    [
      { apps: { "coordination-kit": { path: ".", roles: ["operator", "x"] } }, schema: 2 },
      "coordination-kit/operator is reserved",
    ],
    [{ ...GAMES, coordinator: "nobody" }, "/coordinator: unknown app: nobody"],
    [{ ...GAMES, sharedRoles: [] }, "/sharedRoles: was removed in Coordination Kit 20"],
    [
      { project: { id: "x", roles: ["m"] }, schema: 1 },
      "/project: was removed in Coordination Kit 20",
    ],
    [{ apps: {}, schema: 2 }, "must configure at least one app"],
  ])("refuses %j", (value, message) => {
    expect(() => validateConfig(value)).toThrow(message);
  });
});
