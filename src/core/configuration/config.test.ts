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
      short: "dg",
    },
    "games-workspace": { path: "." },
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
      short: "delivery-kit",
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

  it("accepts default as an ordinary role name", () => {
    const config = validateConfig({
      apps: { a: { defaultRole: "default", path: ".", roles: ["default", "x"] } },
      schema: 2,
    });
    expect(config.apps.a).toMatchObject({ defaultRole: "a/default", roles: ["a/default", "a/x"] });
  });

  it.each([
    [{ ...GAMES, schema: 1 }, "/schema: must be 2"],
    [
      { ...GAMES, requiredChecks: ["tests"] },
      "/requiredChecks: is not accepted: remove it; work verify waits for every CI run on the merge",
    ],
    [
      { ...GAMES, integration: { mergeMethod: "merge" } },
      "/integration: is not accepted: remove it; work verify waits for every CI run on the merge",
    ],
    [
      { ...GAMES, review: [{ mergeMethod: "squash", type: "pr" }] },
      "/review/0: is not accepted: remove it; work verify closes an item once its commit is on " +
        "the default branch and every CI run passed",
    ],
    [{ ...GAMES, review: "chat" }, "/review: must be an array"],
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
    [{ ...GAMES, defaultBranch: "trunk" }, "/defaultBranch: is not accepted: remove it"],
    [{ ...GAMES, remote: "upstream" }, "/remote: is not accepted: remove it"],
    [{ ...GAMES, coordinator: "games-workspace" }, "/coordinator: is not accepted: remove it"],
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
        apps: { "coordination-kit": { defaultRole: "x", path: ".", roles: ["operator", "x"] } },
        schema: 2,
      },
      "coordination-kit/operator is reserved",
    ],
    [{ ...GAMES, sharedRoles: [] }, "/sharedRoles: is not accepted"],
    [
      { ...GAMES, timezone: "America/Toronto" },
      "/timezone: is not accepted: remove it; schedules use the system time zone",
    ],
    [{ ...GAMES, appStateRoot: "var" }, "/appStateRoot: is not accepted"],
    [{ ...GAMES, appStateRoot: "var" }, "Delivery Kit keeps its own state in .delivery-kit/"],
    [{ project: { id: "x", roles: ["m"] }, schema: 1 }, "/project: is not accepted"],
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
      { ...GAMES, renamed: { cats: "dogs" } },
      "/renamed: is not accepted: remove it; run migrate with Coordination Kit 20.5.0 first",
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
