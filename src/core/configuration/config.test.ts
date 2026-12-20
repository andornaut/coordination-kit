import { describe, expect, it } from "vitest";

import { validateConfig } from "./config.ts";

const GAMES = {
  apps: {
    "delivery-kit": { path: "../delivery-kit", short: "delivery" },
    dogs: {
      defaultRole: "tech",
      name: "Dogs",
      path: "../dogs",
      roles: ["art", "gameplay", "tech"],
      short: "dg",
    },
    "games-workspace": { path: ".", short: "coord" },
  },
  schema: 2,
};

describe("validateConfig", () => {
  it("stores each app's roles as role keys", () => {
    const config = validateConfig(GAMES);
    expect(config.apps.dogs).toEqual({
      defaultRole: "dogs/tech",
      name: "Dogs",
      path: "../dogs",
      roles: ["dogs/art", "dogs/gameplay", "dogs/tech"],
      short: "dg",
      workSync: false,
    });
    expect(config.apps["delivery-kit"]).toEqual({
      defaultRole: "delivery-kit",
      name: "delivery-kit",
      path: "../delivery-kit",
      roles: ["delivery-kit"],
      short: "delivery",
      workSync: false,
    });
    expect(config).not.toHaveProperty("deprecated");
    expect(config).not.toHaveProperty("instructionsRoot");
    expect(validateConfig({ ...GAMES, instructionsRoot: "docs/roles" }).instructionsRoot).toBe(
      "docs/roles",
    );
    const own = { ...GAMES.apps.dogs, instructionsRoot: "../dogs/docs/roles" };
    expect(
      validateConfig({ ...GAMES, apps: { ...GAMES.apps, dogs: own } }).apps.dogs,
    ).toMatchObject({
      instructionsRoot: "../dogs/docs/roles",
    });
    const stage = {
      maxRounds: 1,
      reviewers: [{ model: { codex: "fixture" }, name: "correctness", skill: "review.md" }],
      type: "ai",
    };
    expect(validateConfig({ ...GAMES, review: [stage] }).review).toEqual([
      { ...stage, blockOnFail: false, runByDefault: false },
    ]);
    const synced = { ...GAMES.apps.dogs, workSync: true };
    expect(
      validateConfig({ ...GAMES, apps: { ...GAMES.apps, dogs: synced } }).apps.dogs?.workSync,
    ).toBe(true);
  });

  it("validates effective name lengths without changing app IDs or role keys", () => {
    const id = "a".repeat(33);
    const short = "s".repeat(8);
    const name = "N".repeat(32);
    const config = validateConfig({
      apps: {
        [id]: { defaultRole: "tech", name, path: ".", roles: ["art", "tech"], short },
        abcdefgh: { path: "../other" },
        ["b".repeat(32)]: { path: "../long", short: "long" },
      },
      schema: 2,
    });
    expect(config.apps[id]).toMatchObject({
      defaultRole: `${id}/tech`,
      name,
      roles: [`${id}/art`, `${id}/tech`],
      short,
    });
    expect(config.apps.abcdefgh).toMatchObject({
      name: "abcdefgh",
      short: "abcdefgh",
      roles: ["abcdefgh"],
    });
    expect(config.apps["b".repeat(32)]).toMatchObject({ name: "b".repeat(32), short: "long" });
  });

  it.each([
    ["ninechars", { path: "." }, "/apps/ninechars/short: is required: app ID exceeds 8 characters"],
    [
      "a".repeat(33),
      { path: ".", short: "long" },
      `/apps/${"a".repeat(33)}/name: is required: app ID exceeds 32 characters`,
    ],
    ["a", { path: ".", short: "ninechars" }, "/apps/a/short: must be at most 8 characters"],
    ["a", { path: ".", name: "N".repeat(33) }, "/apps/a/name: must be at most 32 characters"],
  ])("refuses invalid effective labels on %s", (id, entry, message) => {
    expect(() => validateConfig({ apps: { [id]: entry }, schema: 2 })).toThrow(message);
  });

  it("accepts default as an ordinary role name", () => {
    const config = validateConfig({
      apps: { a: { defaultRole: "default", path: ".", roles: ["default", "x"] } },
      schema: 2,
    });
    expect(config.apps.a).toMatchObject({ defaultRole: "a/default", roles: ["a/default", "a/x"] });
  });

  it.each([
    [{ ...GAMES, schema: 1 }, "/schema: must be 2"],
    [{ ...GAMES, review: "chat" }, "/review: must be an array"],
    [{ ...GAMES, review: [{ type: "pr" }] }, "/review/0: must be an AI review stage"],
    [
      {
        ...GAMES,
        review: [
          {
            blockOnFail: "yes",
            maxRounds: 1,
            reviewers: [{ model: { codex: "fixture" }, name: "correctness", skill: "review.md" }],
            type: "ai",
          },
        ],
      },
      "/review/0/blockOnFail: must be a boolean",
    ],
    [{ ...GAMES, briefRoot: "docs/roles" }, "/briefRoot: unknown key"],
    [
      { ...GAMES, apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, briefRoot: "docs" } } },
      "/apps/dogs/briefRoot: unknown key",
    ],
    [
      {
        ...GAMES,
        review: [
          {
            blockOnFail: true,
            maxRounds: 1,
            reviewers: [{ model: {}, name: "correctness", skill: "SKILL.md" }],
            runByDefault: true,
            type: "ai",
          },
        ],
      },
      "/review/0/reviewers/0/model: must name a model for codex, claude or both",
    ],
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
    [
      {
        apps: {
          "coordination-kit": {
            defaultRole: "x",
            path: ".",
            roles: ["operator", "x"],
            short: "ck",
          },
        },
        schema: 2,
      },
      "coordination-kit/operator is reserved",
    ],
    [{ apps: {}, schema: 2 }, "must configure at least one app"],
    [{ ...GAMES, instructionsRoot: "/srv/briefs" }, "/instructionsRoot: must be a relative path"],
    [{ ...GAMES, instructionsRoot: 7 }, "/instructionsRoot: must be a non-empty string"],
    [
      {
        ...GAMES,
        apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, instructionsRoot: "/srv/dogs" } },
      },
      "/apps/dogs/instructionsRoot: must be a relative path",
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, instructionsRoot: "" } } },
      "/apps/dogs/instructionsRoot: must be a non-empty string",
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, workSync: "yes" } } },
      "/apps/dogs/workSync: must be a boolean",
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, cats: { path: "../cats", short: "Cats" } } },
      'short name "Cats" contains an uppercase letter',
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, cats: { path: "../cats", short: "dg" } } },
      '/apps/cats/short: "dg" is also the short name of dogs',
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, cats: { path: "../cats", short: "dogs" } } },
      '/apps/cats/short: "dogs" is the ID of another app',
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, cats: { path: "../cats" }, dg: { path: "../dg" } } },
      '/apps/dg/short: "dg" is also the short name of dogs',
    ],
  ])("refuses %j", (value, message) => {
    expect(() => validateConfig(value)).toThrow(message);
  });
});
