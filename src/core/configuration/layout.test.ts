import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture, writeFixtureJson } from "../testFixtures.ts";
import {
  appLayout,
  appRoleKeys,
  gameLayout,
  loadLayout,
  roleKeys,
  UnknownApp,
  UnknownGame,
  validateWorkspaceConfig,
} from "./layout.ts";

const appConfig = {
  apps: {
    dashboard: { name: "Dashboard", path: "../dashboard", roles: ["operator", "dashboard/tech"] },
  },
  kits: {},
  schema: 1,
  sharedRoles: ["coordinator"],
} as const;

describe("workspace layout", () => {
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
        mode: "app",
        registryFile: join(state, "registry.json"),
        varDir: state,
      });
      const app = appLayout(layout, "dashboard");
      expect(app).toMatchObject({
        busDir: join(runtime, "apps/dashboard/bus"),
        repo: join(base, "dashboard"),
        stateDir: join(runtime, "apps/dashboard"),
      });
      expect(gameLayout(layout, "dashboard").busDir).toBe(app.busDir);
      expect(() => gameLayout(layout, "unknown")).toThrow(UnknownGame);
      expect(() => appLayout(layout, "constructor")).toThrow(UnknownApp);
      expect(roleKeys(layout.config)).toEqual(["operator", "dashboard/tech", "coordinator"]);
      expect(appRoleKeys(layout.config, "dashboard")).toEqual(["operator", "dashboard/tech"]);
      expect(JSON.parse(JSON.stringify(layout.config))).toEqual(config);
      expect(validateWorkspaceConfig(layout.config)).toEqual(layout.config);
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

  it("rejects legacy keys and unsupported state roots", () => {
    expect(() => validateWorkspaceConfig({ ...appConfig, apps: undefined })).toThrow(/\/apps:/);
    expect(() => validateWorkspaceConfig({ ...appConfig, games: {} })).toThrow(
      "/games: unknown key",
    );
    expect(() => validateWorkspaceConfig({ ...appConfig, appStateDir: "games" })).toThrow(
      "/appStateDir: unknown key",
    );
    expect(() => validateWorkspaceConfig({ ...appConfig, appStateRoot: "../outside" })).toThrow(
      "/appStateRoot: must be one of",
    );
    for (const key of ["timezone", "wakeMinutes"]) {
      expect(() => validateWorkspaceConfig({ ...appConfig, [key]: [] })).toThrow(
        `/${key}: unknown key`,
      );
    }
    const events = { path: "bus", recipient: "operator", workerParents: [] };
    const dashboard = { ...appConfig.apps.dashboard, events };
    expect(() => validateWorkspaceConfig({ ...appConfig, apps: { dashboard } })).toThrow(
      "/apps/dashboard/events: unknown key",
    );
  });

  it("validates app IDs and paths and rejects retired permissions", () => {
    expect(() =>
      validateWorkspaceConfig({
        ...appConfig,
        apps: { Bad_ID: { name: "Bad", path: "/abs", roles: ["tech"] } },
      }),
    ).toThrow(/\/apps\/Bad_ID\/path: must be a relative path/);
    expect(() => validateWorkspaceConfig({ ...appConfig, permissions: "ignored" })).toThrow(
      "/permissions",
    );
  });
});

describe("coordinator", () => {
  it("accepts a configured workspace role and rejects any other", () => {
    for (const coordinator of ["coordinator", "dashboard/tech"]) {
      expect(validateWorkspaceConfig({ ...appConfig, coordinator }).coordinator).toBe(coordinator);
    }
    expect(() => validateWorkspaceConfig({ ...appConfig, coordinator: "dashboard/art" })).toThrow(
      "/coordinator: must be a configured role",
    );
  });

  it("carries a standalone project's coordinator into the layout", () => {
    const { root } = makeFixture();
    const project = { id: "dashboard", roles: ["operator", "reviewer"] };
    writeFixtureJson(join(root, "coordination-kit.json"), {
      coordinator: "operator",
      project,
      schema: 1,
    });
    expect(loadLayout(root).config.coordinator).toBe("operator");
    writeFixtureJson(join(root, "coordination-kit.json"), {
      coordinator: "builder",
      project,
      schema: 1,
    });
    expect(() => loadLayout(root)).toThrow("/coordinator: must be a configured role");
  });
});

describe("standalone layout", () => {
  it("preserves unqualified roles and configures no apps", () => {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      schema: 1,
      project: { id: "dashboard", roles: ["operator"] },
      review: [],
    });
    writeFixtureJson(join(root, "delivery-adapter.json"), {});
    const layout = loadLayout(root);
    expect(layout.mode).toBe("standalone");
    expect(layout.config.apps).toEqual({});
    expect(roleKeys(layout.config)).toEqual(["operator"]);
    expect(() => appLayout(layout, "dashboard")).toThrow(UnknownApp);
  });
});
