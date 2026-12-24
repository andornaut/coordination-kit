import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { validateConfig } from "./config.ts";

const GAMES = {
  apps: {
    "delivery-kit": { path: "../delivery-kit", short: "delivery" },
    dogs: {
      defaultCrew: "tech",
      name: "Dogs",
      path: "../dogs",
      crews: ["art", "gameplay", "tech"],
      short: "dg",
    },
    "games-workspace": { path: ".", short: "coord" },
  },
  schema: 3,
};

describe("validateConfig", () => {
  it("accepts the schema the configuration reference names", () => {
    const reference = readFileSync(
      new URL("../../../docs/reference/configuration.md", import.meta.url),
      "utf8",
    );
    const [, schema] = /^\| `schema` +\| Yes +\| `(\d+)`\. /mu.exec(reference) ?? [];
    expect(() => validateConfig({ ...GAMES, schema: Number(schema) })).not.toThrow();
  });

  it("stores each app's crews as crew keys", () => {
    const config = validateConfig(GAMES);
    expect(config.apps.dogs).toEqual({
      defaultCrew: "dogs/tech",
      name: "Dogs",
      path: "../dogs",
      crews: ["dogs/art", "dogs/gameplay", "dogs/tech"],
      short: "dg",
      summaries: { maxFileKB: 10, maxTotalKB: 100 },
      workSync: false,
    });
    expect(config.apps["delivery-kit"]).toEqual({
      defaultCrew: "delivery-kit",
      name: "delivery-kit",
      path: "../delivery-kit",
      crews: ["delivery-kit"],
      short: "delivery",
      summaries: { maxFileKB: 10, maxTotalKB: 100 },
      workSync: false,
    });
    expect(config).not.toHaveProperty("instructionsRoot");
    expect(validateConfig({ ...GAMES, instructionsRoot: "docs/crews" }).instructionsRoot).toBe(
      "docs/crews",
    );
    const own = { ...GAMES.apps.dogs, instructionsRoot: "../dogs/docs/crews" };
    expect(
      validateConfig({ ...GAMES, apps: { ...GAMES.apps, dogs: own } }).apps.dogs,
    ).toMatchObject({
      instructionsRoot: "../dogs/docs/crews",
    });
    const stage = {
      maxRounds: 1,
      reviewers: [{ model: { codex: "fixture" }, name: "correctness", skill: "review.md" }],
      type: "ai",
    };
    expect(validateConfig({ ...GAMES, review: [stage] }).review).toEqual([
      { ...stage, blockOnFail: false, runByDefault: false },
    ]);
    const limits = (summaries: unknown) =>
      validateConfig({
        ...GAMES,
        apps: { ...GAMES.apps, dogs: { ...GAMES.apps.dogs, summaries } },
      }).apps.dogs?.summaries;
    expect(limits({ maxTotalKB: 120 })).toEqual({ maxFileKB: 10, maxTotalKB: 120 });
    expect(() => limits({ maxTotalKB: 4 })).toThrow("maxFileKB 10 exceeds maxTotalKB 4");
    expect(() => limits({ maxFileKB: 0.5 })).toThrow("/apps/dogs/summaries/maxFileKB");
    const synced = { ...GAMES.apps.dogs, workSync: true };
    expect(
      validateConfig({ ...GAMES, apps: { ...GAMES.apps, dogs: synced } }).apps.dogs?.workSync,
    ).toBe(true);
  });

  it("validates effective name lengths without changing app IDs or crew keys", () => {
    const id = "a".repeat(33);
    const short = "s".repeat(8);
    const name = "N".repeat(32);
    const config = validateConfig({
      apps: {
        [id]: { defaultCrew: "tech", name, path: ".", crews: ["art", "tech"], short },
        abcdefgh: { path: "../other" },
        ["b".repeat(32)]: { path: "../long", short: "long" },
      },
      schema: 3,
    });
    expect(config.apps[id]).toMatchObject({
      defaultCrew: `${id}/tech`,
      name,
      crews: [`${id}/art`, `${id}/tech`],
      short,
    });
    expect(config.apps.abcdefgh).toMatchObject({
      name: "abcdefgh",
      short: "abcdefgh",
      crews: ["abcdefgh"],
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
    expect(() => validateConfig({ apps: { [id]: entry }, schema: 3 })).toThrow(message);
  });

  it("accepts default as an ordinary crew name", () => {
    const config = validateConfig({
      apps: { a: { defaultCrew: "default", path: ".", crews: ["default", "x"] } },
      schema: 3,
    });
    expect(config.apps.a).toMatchObject({ defaultCrew: "a/default", crews: ["a/default", "a/x"] });
  });

  it.each([
    [{ ...GAMES, schema: 2 }, "/schema: must be 3"],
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
    [{ ...GAMES, briefRoot: "docs/crews" }, "/briefRoot: unknown key"],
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
    [{ apps: { "Bad App": { path: "." } }, schema: 3 }, 'app ID "Bad App" contains whitespace'],
    [
      { apps: { a: { defaultCrew: "z", path: ".", crews: ["x/y", "z"] } }, schema: 3 },
      'crew "x/y" contains a slash',
    ],
    [{ apps: { a: { path: ".", crews: ["solo"] } }, schema: 3 }, "at least two crews"],
    [
      { apps: { a: { path: ".", crews: ["x", "y"] } }, schema: 3 },
      "/apps/a/defaultCrew: is required with crews",
    ],
    [
      { apps: { a: { defaultCrew: "c", path: ".", crews: ["x", "y"] } }, schema: 3 },
      "must be one of the crews of a",
    ],
    [{ apps: { a: { defaultCrew: "a", path: "." } }, schema: 3 }, "needs crews"],
    [
      {
        apps: {
          "coordination-kit": {
            defaultCrew: "x",
            path: ".",
            crews: ["operator", "x"],
            short: "ck",
          },
        },
        schema: 3,
      },
      "coordination-kit/operator is reserved",
    ],
    [{ apps: {}, schema: 3 }, "must configure at least one app"],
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
