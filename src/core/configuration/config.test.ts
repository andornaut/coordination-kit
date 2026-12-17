import { describe, expect, it } from "vitest";

import { currentName, validateConfig } from "./config.ts";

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
    expect(validateConfig({ ...GAMES, coordinator: "dogs/tech" }).coordinator).toBe("dogs/tech");
  });

  it("keeps an optional IANA time zone", () => {
    expect(validateConfig(GAMES).timezone).toBeUndefined();
    expect(validateConfig({ ...GAMES, timezone: "America/Toronto" }).timezone).toBe(
      "America/Toronto",
    );
  });

  it.each([
    [{ ...GAMES, schema: 1 }, "/schema: must be 2"],
    [{ apps: { "Bad App": { path: "." } }, schema: 2 }, 'app ID "Bad App" contains whitespace'],
    [
      { apps: { a: { defaultRole: "z", path: ".", roles: ["x/y", "z"] } }, schema: 2 },
      'role "x/y" contains a slash',
    ],
    [{ apps: { a: { path: ".", roles: ["solo"] } }, schema: 2 }, "at least two roles"],
    [
      { apps: { a: { path: ".", roles: ["x", "y"] } }, schema: 2 },
      "/apps/a/defaultRole: is required with roles",
    ],
    [
      { apps: { a: { defaultRole: "c", path: ".", roles: ["x", "y"] } }, schema: 2 },
      "must be one of the roles of a",
    ],
    [{ apps: { a: { defaultRole: "a", path: "." } }, schema: 2 }, "needs roles"],
    [{ ...GAMES, coordinator: "dogs" }, "/coordinator: app dogs has several roles"],
    [
      {
        apps: { "coordination-kit": { defaultRole: "x", path: ".", roles: ["operator", "x"] } },
        schema: 2,
      },
      "coordination-kit/operator is reserved",
    ],
    [{ ...GAMES, coordinator: "nobody" }, "/coordinator: unknown app: nobody"],
    [{ ...GAMES, sharedRoles: [] }, "/sharedRoles: was removed in Coordination Kit 20"],
    [
      { project: { id: "x", roles: ["m"] }, schema: 1 },
      "/project: was removed in Coordination Kit 20",
    ],
    [{ apps: {}, schema: 2 }, "must configure at least one app"],
    [{ ...GAMES, timezone: "Mars/Olympus" }, "/timezone: must be an IANA time zone name"],
    [{ ...GAMES, timezone: "+05:00" }, "/timezone: must be an IANA time zone name"],
    [{ ...GAMES, timezone: 5 }, "/timezone: must be a non-empty string"],
    [{ ...GAMES, renamed: { dogs: "cats" } }, "/renamed/dogs: is configured"],
    [{ ...GAMES, renamed: { cats: "nobody" } }, "/renamed/cats: must name a configured app"],
    [{ ...GAMES, renamed: { "cats/x": "dogs/y" } }, "must name a configured role"],
    [{ ...GAMES, renamed: { cats: "dogs/tech" } }, "must name an app for an app"],
  ])("refuses %j", (value, message) => {
    expect(() => validateConfig(value)).toThrow(message);
  });
});

describe("currentName", () => {
  const config = validateConfig({
    ...GAMES,
    renamed: { "cats/tech": "dogs/tech", "game-coordinator": "games-workspace" },
  });

  it("maps a former app, its roles and a former role, and keeps current names", () => {
    expect(currentName(config, "game-coordinator")).toBe("games-workspace");
    expect(currentName(config, "game-coordinator/x")).toBe("games-workspace/x");
    expect(currentName(config, "cats/tech")).toBe("dogs/tech");
    expect(currentName(config, "cats", "app")).toBe("cats");
    expect(currentName(config, "dogs/art")).toBe("dogs/art");
  });
});
