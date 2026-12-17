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
  it.each([undefined, "var"] as const)(
    "uses canonical paths with appStateRoot %s",
    (appStateRoot) => {
      const { base, root } = makeFixture();
      const config = appStateRoot === undefined ? appConfig : { ...appConfig, appStateRoot };
      const configFile = join(root, "coordination-kit.json");
      const state = join(root, ".coordination-kit");
      const runtime = appStateRoot === undefined ? state : join(root, appStateRoot);
      writeFixtureJson(configFile, config);

      const layout = loadLayout(root);
      expect(layout).toMatchObject({
        configFile,
        registryFile: join(state, "registry.json"),
        varDir: state,
      });
      expect(appLayout(layout, "dashboard")).toMatchObject({
        busDir: join(runtime, "apps/dashboard/bus"),
        repo: join(base, "dashboard"),
        stateDir: join(runtime, "apps/dashboard"),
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
    },
  );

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
    writeFixtureJson(join(root, "coordination-kit.json"), { ...appConfig, appStateRoot: "var" });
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
});
