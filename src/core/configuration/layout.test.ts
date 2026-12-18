import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture, writeFixtureJson } from "../testFixtures.ts";
import {
  appLayout,
  appRoleKeys,
  loadLayout,
  projectApp,
  projectSettings,
  roleKeys,
  rootApp,
  UnknownApp,
} from "./layout.ts";

const appConfig = {
  apps: {
    coordinator: { path: "." },
    dashboard: {
      defaultRole: "tech",
      name: "Dashboard",
      path: "../dashboard",
      roles: ["operator", "tech"],
    },
  },
  schema: 2,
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
    expect(roleKeys(layout.config)).toEqual([
      "coordinator",
      "dashboard/operator",
      "dashboard/tech",
    ]);
    expect(appRoleKeys(layout.config, "dashboard")).toEqual([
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

  it("refuses a legacy registry in the alternate state directory", () => {
    const { root } = makeFixture();
    const oldRuntime = join(root, "var");
    mkdirSync(oldRuntime);
    writeFileSync(join(oldRuntime, "registry.json"), "{}");
    writeFixtureJson(join(root, "coordination-kit.json"), appConfig);
    expect(() => loadLayout(root)).toThrow(`${oldRuntime}: conflicting workspace state`);
  });

  it("treats one app at the root as a single project", () => {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      apps: { dashboard: { path: "." } },
      review: [],
      schema: 2,
    });
    const layout = loadLayout(root);
    expect(projectApp(layout)).toBe("dashboard");
    expect(projectSettings(layout)?.project).toEqual({ id: "dashboard", roles: ["dashboard"] });
    expect(appLayout(layout, "dashboard").repo).toBe(root);
  });

  it("finds the root app by its normalized path", () => {
    const at = (paths: Record<string, string>) =>
      rootApp({
        config: {
          apps: Object.fromEntries(
            Object.entries(paths).map(([id, path]) => [
              id,
              { defaultRole: id, name: id, path, roles: [id], short: id, workSync: false },
            ]),
          ),
          schema: 2,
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
              defaultRole: "only",
              name: "only",
              path: "./",
              roles: ["only"],
              short: "only",
              workSync: false,
            },
          },
          schema: 2,
        },
      }),
    ).toBe("only");
  });
});
