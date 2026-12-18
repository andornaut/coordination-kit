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
    });
    expect(config.apps["delivery-kit"]).toEqual({
      defaultRole: "delivery-kit",
      name: "delivery-kit",
      path: "../delivery-kit",
      roles: ["delivery-kit"],
      short: "delivery-kit",
    });
    expect(config).not.toHaveProperty("deprecated");
    expect(config).not.toHaveProperty("briefRoot");
    expect(validateConfig({ ...GAMES, briefRoot: "docs/roles" }).briefRoot).toBe("docs/roles");
    const own = { ...GAMES.apps.dogs, briefRoot: "../dogs/docs/roles" };
    expect(
      validateConfig({ ...GAMES, apps: { ...GAMES.apps, dogs: own } }).apps.dogs,
    ).toMatchObject({
      briefRoot: "../dogs/docs/roles",
    });
  });

  it.each(["games-workspace", "nobody", 7])(
    "accepts and ignores the deprecated coordinator %j",
    (coordinator) => {
      const config = validateConfig({ ...GAMES, coordinator });
      expect(config).not.toHaveProperty("coordinator");
      expect(config.deprecated).toEqual([
        {
          message: expect.stringContaining("removed in Coordination Kit 21") as string,
          pointer: "/coordinator",
        },
      ]);
    },
  );

  it("accepts default as an ordinary role name", () => {
    const config = validateConfig({
      apps: { a: { defaultRole: "default", path: ".", roles: ["default", "x"] } },
      schema: 2,
    });
    expect(config.apps.a).toMatchObject({ defaultRole: "a/default", roles: ["a/default", "a/x"] });
  });

  it("reads required checks at the top level and the merge method on the PR stage", () => {
    const config = validateConfig({
      ...GAMES,
      requiredChecks: ["CI / unit"],
      review: [{ mergeMethod: "squash", type: "pr" }],
    });
    expect(config).toMatchObject({
      requiredChecks: ["CI / unit"],
      review: [{ mergeMethod: "squash", type: "pr" }],
    });
    expect(config).not.toHaveProperty("integration");
    expect(config).not.toHaveProperty("deprecated");
  });

  it("accepts a safe default branch and remote and notes the deprecated default branch", () => {
    const config = validateConfig({ ...GAMES, defaultBranch: "release/trunk", remote: "upstream" });
    expect(config).toMatchObject({ defaultBranch: "release/trunk", remote: "upstream" });
    expect(config.deprecated).toEqual([
      {
        message: expect.stringContaining("removed in Coordination Kit 21") as string,
        pointer: "/defaultBranch",
      },
    ]);
  });

  it("maps the deprecated integration object onto the keys that replace it", () => {
    const config = validateConfig({
      ...GAMES,
      integration: { mergeMethod: "rebase", requiredChecks: ["test"] },
      review: [{ type: "pr" }],
    });
    expect(config).toMatchObject({
      requiredChecks: ["test"],
      review: [{ mergeMethod: "rebase", type: "pr" }],
    });
    expect(config).not.toHaveProperty("integration");
    expect(config.deprecated).toEqual([
      {
        message: expect.stringContaining(
          "removed in Coordination Kit 21: move requiredChecks to the top level",
        ) as string,
        pointer: "/integration",
      },
    ]);
    // Without a PR stage the merge method had no effect and maps to nothing.
    expect(validateConfig({ ...GAMES, integration: { mergeMethod: "squash" } })).not.toHaveProperty(
      "review",
    );
  });

  it.each([
    [{ ...GAMES, schema: 1 }, "/schema: must be 2"],
    [
      { ...GAMES, integration: { requiredChecks: ["a"] }, requiredChecks: ["b"] },
      "/integration/requiredChecks: is also set as /requiredChecks",
    ],
    [
      {
        ...GAMES,
        integration: { mergeMethod: "merge" },
        review: [{ mergeMethod: "squash", type: "pr" }],
      },
      "/integration/mergeMethod: is also set as /review/0/mergeMethod",
    ],
    [
      { ...GAMES, review: [{ mergeMethod: "fast-forward", type: "pr" }] },
      "/review/0/mergeMethod: must be one of merge, squash, rebase",
    ],
    [
      { ...GAMES, integration: { mergeMethod: "fast-forward" } },
      "/integration/mergeMethod: must be one of merge, squash, rebase",
    ],
    // The remote URL names the forge and project.
    [
      { ...GAMES, integration: { provider: "github", repository: "group/repo" } },
      "/integration/repository: was removed in Coordination Kit 20: the remote URL names the forge",
    ],
    [
      { ...GAMES, integration: { hostname: "gitlab.example.invalid" } },
      "/integration/hostname: was removed in Coordination Kit 20",
    ],
    [{ ...GAMES, review: "chat" }, "/review: must be an array"],
    [
      {
        ...GAMES,
        review: [
          {
            blockOnFail: true,
            maxRounds: 1,
            reviewers: [{ model: "fixture", name: "correctness", skill: "review.md" }],
            type: "ai",
          },
        ],
      },
      "/review/0/runByDefault: is required",
    ],
    [{ ...GAMES, defaultBranch: "release/../trunk" }, "/defaultBranch: must be a safe branch name"],
    [{ ...GAMES, remote: "-fetch" }, "/remote: must be a safe remote name"],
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
    [{ ...GAMES, requiredChecks: ["a", "a"] }, "/requiredChecks"],
    [{ ...GAMES, requiredChecks: [" a"] }, "/requiredChecks/0: must not have leading"],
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
    [{ ...GAMES, sharedRoles: [] }, "/sharedRoles: was removed in Coordination Kit 20"],
    [
      { ...GAMES, timezone: "America/Toronto" },
      "/timezone: was removed in Coordination Kit 20: remove it; schedules use the system time zone",
    ],
    [{ ...GAMES, appStateRoot: "var" }, "/appStateRoot: was removed in Coordination Kit 20"],
    [{ ...GAMES, appStateRoot: "var" }, "Delivery Kit keeps its own state in .delivery-kit/"],
    [
      { project: { id: "x", roles: ["m"] }, schema: 1 },
      "/project: was removed in Coordination Kit 20",
    ],
    [{ apps: {}, schema: 2 }, "must configure at least one app"],
    [{ ...GAMES, briefRoot: "/srv/briefs" }, "/briefRoot: must be a relative path"],
    [{ ...GAMES, briefRoot: 7 }, "/briefRoot: must be a non-empty string"],
    [
      { ...GAMES, apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, briefRoot: "/srv/dogs" } } },
      "/apps/dogs/briefRoot: must be a relative path",
    ],
    [
      { ...GAMES, apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, briefRoot: "" } } },
      "/apps/dogs/briefRoot: must be a non-empty string",
    ],
    [{ ...GAMES, renamed: { dogs: "cats" } }, "/renamed/dogs: is configured"],
    [{ ...GAMES, renamed: { cats: "nobody" } }, "/renamed/cats: must name a configured app"],
    [{ ...GAMES, renamed: { "cats/x": "dogs/y" } }, "must name a configured role"],
    [{ ...GAMES, renamed: { cats: "dogs/tech" } }, "must name an app for an app"],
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
