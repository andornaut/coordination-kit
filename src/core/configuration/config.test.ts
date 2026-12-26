import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { validateConfig } from "./config.ts";

const GAMES = {
  projects: {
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
  schema: 4,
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

  it("stores each project's roles as addresses", () => {
    const config = validateConfig(GAMES);
    expect(config.projects.dogs).toEqual({
      defaultRole: "dogs/tech",
      name: "Dogs",
      path: "../dogs",
      roles: ["dogs/art", "dogs/gameplay", "dogs/tech"],
      short: "dg",
      summaries: { maxFileKB: 10, maxTotalKB: 100 },
      workSync: false,
    });
    expect(config.projects["delivery-kit"]).toEqual({
      defaultRole: "delivery-kit",
      name: "delivery-kit",
      path: "../delivery-kit",
      roles: ["delivery-kit"],
      short: "delivery",
      summaries: { maxFileKB: 10, maxTotalKB: 100 },
      workSync: false,
    });
    expect(config).not.toHaveProperty("instructionsRoot");
    expect(validateConfig({ ...GAMES, instructionsRoot: "docs/roles" }).instructionsRoot).toBe(
      "docs/roles",
    );
    const own = { ...GAMES.projects.dogs, instructionsRoot: "../dogs/docs/roles" };
    expect(
      validateConfig({ ...GAMES, projects: { ...GAMES.projects, dogs: own } }).projects.dogs,
    ).toMatchObject({
      instructionsRoot: "../dogs/docs/roles",
    });
    const stage = {
      maxRounds: 1,
      reviewers: [{ model: { codex: "fixture" }, name: "correctness", instructions: "review.md" }],
      type: "ai",
    };
    expect(validateConfig({ ...GAMES, review: [stage] }).review).toEqual([
      { ...stage, blockOnFail: false, runByDefault: false },
    ]);
    const limits = (summaries: unknown) =>
      validateConfig({
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, summaries } },
      }).projects.dogs?.summaries;
    expect(limits({ maxTotalKB: 120 })).toEqual({ maxFileKB: 10, maxTotalKB: 120 });
    expect(() => limits({ maxTotalKB: 4 })).toThrow("maxFileKB 10 exceeds maxTotalKB 4");
    expect(() => limits({ maxFileKB: 0.5 })).toThrow("/projects/dogs/summaries/maxFileKB");
    const synced = { ...GAMES.projects.dogs, workSync: true };
    expect(
      validateConfig({ ...GAMES, projects: { ...GAMES.projects, dogs: synced } }).projects.dogs
        ?.workSync,
    ).toBe(true);
  });

  it("validates effective name lengths without changing project IDs or addresses", () => {
    const id = "a".repeat(33);
    const short = "s".repeat(8);
    const name = "N".repeat(32);
    const config = validateConfig({
      projects: {
        [id]: { defaultRole: "tech", name, path: ".", roles: ["art", "tech"], short },
        abcdefgh: { path: "../other" },
        ["b".repeat(32)]: { path: "../long", short: "long" },
      },
      schema: 4,
    });
    expect(config.projects[id]).toMatchObject({
      defaultRole: `${id}/tech`,
      name,
      roles: [`${id}/art`, `${id}/tech`],
      short,
    });
    expect(config.projects.abcdefgh).toMatchObject({
      name: "abcdefgh",
      short: "abcdefgh",
      roles: ["abcdefgh"],
    });
    expect(config.projects["b".repeat(32)]).toMatchObject({ name: "b".repeat(32), short: "long" });
  });

  it.each([
    ["a", { path: ".", short: "ninechars" }, "/projects/a/short: must be at most 8 characters"],
    ["a", { path: ".", name: "N".repeat(33) }, "/projects/a/name: must be at most 32 characters"],
  ])("refuses invalid effective labels on %s", (id, entry, message) => {
    expect(() => validateConfig({ projects: { [id]: entry }, schema: 4 })).toThrow(message);
  });

  it("accepts default as an ordinary role name", () => {
    const config = validateConfig({
      projects: { a: { defaultRole: "default", path: ".", roles: ["default", "x"] } },
      schema: 4,
    });
    expect(config.projects.a).toMatchObject({
      defaultRole: "a/default",
      roles: ["a/default", "a/x"],
    });
  });

  it.each([
    [{ ...GAMES, schema: 3 }, "/schema: must be 4"],
    [{ ...GAMES, review: "chat" }, "/review: must be an array"],
    [{ ...GAMES, review: [{ type: "pr" }] }, "/review/0: must be an AI review stage"],
    [
      {
        ...GAMES,
        review: [
          {
            blockOnFail: "yes",
            maxRounds: 1,
            reviewers: [
              { model: { codex: "fixture" }, name: "correctness", instructions: "review.md" },
            ],
            type: "ai",
          },
        ],
      },
      "/review/0/blockOnFail: must be a boolean",
    ],
    [{ ...GAMES, briefRoot: "docs/roles" }, "/briefRoot: unknown key"],
    [
      {
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, briefRoot: "docs" } },
      },
      "/projects/dogs/briefRoot: unknown key",
    ],
    [
      {
        ...GAMES,
        review: [
          {
            blockOnFail: true,
            maxRounds: 1,
            reviewers: [{ model: {}, name: "correctness", instructions: "REVIEW.md" }],
            runByDefault: true,
            type: "ai",
          },
        ],
      },
      "/review/0/reviewers/0/model: must name a model for codex, claude or both",
    ],
    [
      { projects: { "Bad Project": { path: "." } }, schema: 4 },
      'project ID "Bad Project" contains whitespace',
    ],
    [
      { projects: { a: { defaultRole: "z", path: ".", roles: ["x/y", "z"] } }, schema: 4 },
      'role "x/y" contains a slash',
    ],
    [{ projects: { a: { path: ".", roles: ["solo"] } }, schema: 4 }, "at least two roles"],
    [
      { projects: { a: { path: ".", roles: ["x", "y"] } }, schema: 4 },
      "/projects/a/defaultRole: is required with roles",
    ],
    [
      { projects: { a: { defaultRole: "c", path: ".", roles: ["x", "y"] } }, schema: 4 },
      "must be one of the roles of a",
    ],
    [{ projects: { a: { defaultRole: "a", path: "." } }, schema: 4 }, "needs roles"],
    [
      {
        projects: {
          "coordination-kit": {
            defaultRole: "x",
            path: ".",
            roles: ["operator", "x"],
            short: "ck",
          },
        },
        schema: 4,
      },
      "coordination-kit/operator is reserved",
    ],
    [{ projects: {}, schema: 4 }, "must configure at least one project"],
    [{ ...GAMES, instructionsRoot: "/srv/briefs" }, "/instructionsRoot: must be a relative path"],
    [{ ...GAMES, instructionsRoot: 7 }, "/instructionsRoot: must be a non-empty string"],
    [
      {
        ...GAMES,
        projects: {
          ...GAMES.projects,
          dogs: { ...GAMES.projects.dogs, instructionsRoot: "/srv/dogs" },
        },
      },
      "/projects/dogs/instructionsRoot: must be a relative path",
    ],
    [
      {
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, instructionsRoot: "" } },
      },
      "/projects/dogs/instructionsRoot: must be a non-empty string",
    ],
    [
      {
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, workSync: "yes" } },
      },
      "/projects/dogs/workSync: must be a boolean",
    ],
    [
      { ...GAMES, projects: { ...GAMES.projects, cats: { path: "../cats", short: "Cats" } } },
      'short name "Cats" contains an uppercase letter',
    ],
    [
      { ...GAMES, projects: { ...GAMES.projects, cats: { path: "../cats", short: "dg" } } },
      '/projects/cats/short: "dg" is also the short name of dogs',
    ],
    [
      { ...GAMES, projects: { ...GAMES.projects, cats: { path: "../cats", short: "dogs" } } },
      '/projects/cats/short: "dogs" is the ID of another project',
    ],
    [
      {
        ...GAMES,
        projects: { ...GAMES.projects, cats: { path: "../cats" }, dg: { path: "../dg" } },
      },
      '/projects/dg/short: "dg" is also the short name of dogs',
    ],
  ])("refuses %j", (value, message) => {
    expect(() => validateConfig(value)).toThrow(message);
  });
});
