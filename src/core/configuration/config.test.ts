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
    const limits = (summaries: unknown) =>
      validateConfig({
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, summaries } },
      }).projects.dogs?.summaries;
    expect(limits({ maxTotalKB: 120 })).toEqual({ maxFileKB: 10, maxTotalKB: 120 });
    expect(() => limits({ maxTotalKB: 4 })).toThrow(
      "/projects/dogs/summaries/maxFileKB: must not exceed maxTotalKB",
    );
    expect(() => limits({ maxFileKB: 0.5 })).toThrow("/projects/dogs/summaries/maxFileKB");
    const synced = { ...GAMES.projects.dogs, workSync: true };
    expect(
      validateConfig({ ...GAMES, projects: { ...GAMES.projects, dogs: synced } }).projects.dogs
        ?.workSync,
    ).toBe(true);
  });

  it("reads what a project requires of its items", () => {
    const dogs = (settings: object) =>
      validateConfig({
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, ...settings } },
      }).projects.dogs;
    const required = {
      plan: { required: true },
      pr: { required: true },
      review: { harness: "codex", required: true },
    };
    expect(dogs(required)).toMatchObject(required);
    for (const [settings, problem] of [
      [{ plan: { required: "yes" } }, "/projects/dogs/plan/required: must be a boolean"],
      [{ plan: { harness: "codex" } }, "/projects/dogs/plan/harness: unknown key"],
      [{ pr: { required: "yes" } }, "/projects/dogs/pr/required: must be a boolean"],
      [{ review: { required: 1 } }, "/projects/dogs/review/required: must be a boolean"],
      [
        { review: { harness: "grok" } },
        "/projects/dogs/review/harness: grok cannot review: with a Cursor sign-in, Grok Build refuses " +
          "--json-schema, which the report needs. Use one of claude, codex, pi-roam",
      ],
    ] as const) {
      expect(() => dogs(settings)).toThrow(problem);
    }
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
    [{ ...GAMES, briefRoot: "docs/roles" }, "/briefRoot: unknown key"],
    [
      {
        ...GAMES,
        projects: { ...GAMES.projects, dogs: { ...GAMES.projects.dogs, briefRoot: "docs" } },
      },
      "/projects/dogs/briefRoot: unknown key",
    ],
    [
      { projects: { "Bad Project": { path: "." } }, schema: 4 },
      "project ID contains whitespace; use lowercase letters, digits, dashes and underscores",
    ],
    [
      { projects: { a: { defaultRole: "z", path: ".", roles: ["x/y", "z"] } }, schema: 4 },
      "role contains a slash; use lowercase letters, digits, dashes and underscores",
    ],
    [{ projects: { a: { path: ".", roles: ["solo"] } }, schema: 4 }, "at least two roles"],
    [
      { projects: { a: { defaultRole: "x", path: ".", roles: ["x", "task-2"] } }, schema: 4 },
      "/projects/a/roles/1: is the name of a one-off session",
    ],
    [
      { projects: { a: { defaultRole: "x", path: ".", roles: ["x", "web-2024"] } }, schema: 4 },
      "/projects/a/roles/1: is the name of a one-off session",
    ],
    [
      { projects: { a: { path: ".", roles: ["x", "y"] } }, schema: 4 },
      "/projects/a/defaultRole: is required with roles",
    ],
    [
      { projects: { a: { defaultRole: "c", path: ".", roles: ["x", "y"] } }, schema: 4 },
      "must be one of the declared roles",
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
      "/projects/coordination-kit/roles/0: is reserved for Coordination Kit; use a different role name",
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
      "short name contains an uppercase letter; use lowercase letters, digits, dashes and underscores",
    ],
    [
      { ...GAMES, projects: { ...GAMES.projects, cats: { path: "../cats", short: "dg" } } },
      "/projects/cats/short: must be unique across projects",
    ],
    [
      { ...GAMES, projects: { ...GAMES.projects, cats: { path: "../cats", short: "dogs" } } },
      "/projects/cats/short: must differ from every project ID",
    ],
    [
      {
        ...GAMES,
        projects: { ...GAMES.projects, cats: { path: "../cats" }, dg: { path: "../dg" } },
      },
      "/projects/dg/short: must be unique across projects",
    ],
    [{ ...GAMES, kit: "global" }, '/kit: must be "path" or "pinned"'],
    [{ ...GAMES, coordinator: "cats" }, "/coordinator: must be the ID of a configured project"],
  ])("refuses %j", (value, message) => {
    expect(() => validateConfig(value)).toThrow(message);
  });

  it("names invalid parts and accepted forms without echoing supplied values", () => {
    const marker = "DO_NOT_PRINT";
    const errorOf = (value: unknown, configFile?: string): string => {
      try {
        validateConfig(value, configFile);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected configuration to be invalid");
    };
    const cases = [
      {
        part: "/projects/sample/short",
        value: { projects: { sample: { path: ".", short: marker } }, schema: 4 },
      },
      {
        part: "/projects/sample/roles/1",
        value: { projects: { sample: { path: ".", roles: ["art", marker] } }, schema: 4 },
      },
      {
        part: "/projects/sample/defaultRole",
        value: {
          projects: { sample: { path: ".", defaultRole: marker, roles: ["art", "tech"] } },
          schema: 4,
        },
      },
      {
        part: "/projects/sample/name",
        value: { projects: { sample: { path: ".", name: marker.repeat(3) } }, schema: 4 },
      },
      {
        part: "/launch/mode",
        value: { projects: { sample: { path: "." } }, launch: { mode: marker }, schema: 4 },
      },
    ];
    for (const { part, value } of cases) {
      const message = errorOf(value);
      expect(message).toContain(part);
      expect(message).not.toContain(marker);
    }
    expect(errorOf(cases[0]!.value)).toContain(
      "use lowercase letters, digits, dashes and underscores",
    );
    const pathed = errorOf({ projects: {}, schema: 4 }, "/DO_NOT_PRINT/coordination-kit.json");
    expect(pathed).toContain("coordination-kit.json is invalid:");
    expect(pathed).toContain("/projects: must configure at least one project");
    expect(pathed).not.toContain("DO_NOT_PRINT");
    const duplicate = errorOf({
      projects: {
        one: { path: ".", short: "do_not" },
        two: { path: ".", short: "do_not" },
      },
      schema: 4,
    });
    expect(duplicate).toContain("/projects/two/short: must be unique across projects");
    expect(duplicate).not.toContain("do_not");
  });
});
