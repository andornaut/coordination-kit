import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture, writeFixtureJson } from "../testFixtures.ts";
import {
  appCrewKeys,
  appLayout,
  crewKeys,
  loadLayout,
  projectApp,
  projectSettings,
  rootApp,
  UnknownApp,
} from "./layout.ts";

const appConfig = {
  apps: {
    coordinator: { path: ".", short: "coord" },
    dashboard: {
      defaultCrew: "tech",
      name: "Dashboard",
      short: "dash",
      path: "../dashboard",
      crews: ["operator", "tech"],
    },
  },
  schema: 3,
} as const;

describe("layout", () => {
  it("uses canonical paths", () => {
    const { base, root } = makeFixture();
    const configFile = join(root, "coordination-kit.json");
    const state = join(root, ".coordination-kit");
    writeFixtureJson(configFile, appConfig);

    const layout = loadLayout(root);
    expect(layout).toMatchObject({
      configFile,
      registryFile: join(state, "registry.json"),
      varDir: state,
    });
    expect(appLayout(layout, "dashboard")).toEqual({
      appId: "dashboard",
      name: "Dashboard",
      repo: join(base, "dashboard"),
    });
    expect(() => appLayout(layout, "constructor")).toThrow(UnknownApp);
    expect(crewKeys(layout.config)).toEqual([
      "coordinator",
      "dashboard/operator",
      "dashboard/tech",
    ]);
    expect(appCrewKeys(layout.config, "dashboard")).toEqual([
      "dashboard/operator",
      "dashboard/tech",
    ]);
    expect(projectApp(layout)).toBeNull();
    expect(existsSync(layout.varDir)).toBe(false);
  });

  it("requires the canonical config even if config.json exists", () => {
    const { root } = makeFixture();
    renameSync(join(root, "coordination-kit.json"), join(root, "config.json"));
    expect(() => loadLayout(root)).toThrow(/coordination-kit\.json.*ENOENT/);
  });

  it("treats one app at the root as a single project", () => {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      apps: { dashboard: { path: ".", short: "dash" } },
      review: [],
      schema: 3,
    });
    const layout = loadLayout(root);
    expect(projectApp(layout)).toBe("dashboard");
    expect(projectSettings(layout)?.project).toEqual({ id: "dashboard", crews: ["dashboard"] });
    expect(appLayout(layout, "dashboard").repo).toBe(root);
  });

  it("finds the root app by its normalized path", () => {
    const at = (paths: Record<string, string>) =>
      rootApp({
        config: {
          apps: Object.fromEntries(
            Object.entries(paths).map(([id, path]) => [
              id,
              { defaultCrew: id, name: id, path, crews: [id], short: id, workSync: false },
            ]),
          ),
          schema: 3,
        },
      });
    for (const path of [".", "./", "apps/..", "./apps/../"]) {
      expect(at({ coordinator: path, game: "../game" }), path).toBe("coordinator");
    }
    expect(at({ coordinator: "..", game: "../game" })).toBeNull();
    expect(at({ coordinator: ".", other: "./" })).toBeNull();
    expect(
      projectApp({
        config: {
          apps: {
            only: {
              defaultCrew: "only",
              name: "only",
              path: "./",
              crews: ["only"],
              short: "only",
              workSync: false,
            },
          },
          schema: 3,
        },
      }),
    ).toBe("only");
  });
});
