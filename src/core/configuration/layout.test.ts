import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture, writeFixtureJson } from "../testFixtures.ts";
import {
  appLayout,
  appRoleKeys,
  gameLayout,
  loadLayout,
  reviewScope,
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
  timezone: "UTC",
  wakeMinutes: [],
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
        reviewDir: join(state, "reviews"),
        routeFile: join(state, "route.json"),
        varDir: state,
      });
      const app = appLayout(layout, "dashboard");
      expect(app).toMatchObject({
        busDir: join(runtime, "apps/dashboard/bus"),
        configFile: join(base, "dashboard/delivery-kit.json"),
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

describe("events source", () => {
  const events = {
    path: "var/apps/dashboard/bus",
    recipient: "operator",
    workerParents: ["dashboard/tech"],
  };

  it("resolves a workspace app's bus and roles from events", () => {
    const { root } = makeFixture();
    const dashboard = { ...appConfig.apps.dashboard, events };
    writeFixtureJson(join(root, "coordination-kit.json"), { ...appConfig, apps: { dashboard } });
    const layout = loadLayout(root);
    expect(appLayout(layout, "dashboard")).toMatchObject({
      busDir: join(root, "var/apps/dashboard/bus"),
      events,
      stateDir: join(root, ".coordination-kit/apps/dashboard"),
    });
    expect(gameLayout(layout, "dashboard").events).toEqual(events);
  });

  it("opts a standalone project into an app with its own bus", () => {
    const { root } = makeFixture();
    const project = { id: "dashboard", roles: ["operator"] };
    writeFixtureJson(join(root, "coordination-kit.json"), {
      events: { ...events, path: "runner/bus", workerParents: [] },
      project,
      schema: 1,
    });
    const layout = loadLayout(root);
    expect(layout.config.apps.dashboard).toMatchObject({ path: ".", roles: ["operator"] });
    expect(appLayout(layout, "dashboard")).toMatchObject({
      busDir: join(root, "runner/bus"),
      events: { path: "runner/bus", recipient: "operator", workerParents: [] },
      repo: root,
    });
    expect(reviewScope(layout, "dashboard").stateDir).toBe(
      join(root, ".coordination-kit/reviews/dashboard"),
    );
  });
});

describe("standalone layout", () => {
  it("preserves unqualified roles and keeps the opted-in bus separate from review state", () => {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      schema: 1,
      project: { id: "dashboard", roles: ["operator"] },
      review: [],
    });
    expect(loadLayout(root).config.apps).toEqual({});
    writeFixtureJson(join(root, "delivery-adapter.json"), {});
    const layout = loadLayout(root);
    expect(layout.mode).toBe("standalone");
    expect(roleKeys(layout.config)).toEqual(["operator"]);
    expect(appLayout(layout, "dashboard").busDir).toBe(
      join(root, ".coordination-kit/apps/dashboard/bus"),
    );
    expect(reviewScope(layout, "dashboard").stateDir).toBe(
      join(root, ".coordination-kit/reviews/dashboard"),
    );
  });
});
