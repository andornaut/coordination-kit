import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { appLayout, gameLayout, type Layout, loadLayout } from "../../core/configuration/layout.ts";
import {
  coordinatorConfig,
  makeFixture,
  projectConfig,
  registryInput,
  TEST_CLOCK,
  writeFixtureJson,
} from "../../core/testFixtures.ts";
import { createRegistry, type Registry, updateRegistry } from "../../registry/index.ts";
import { configuredReviewRecipient, readRoleRoute, RouteError, routeRecipient } from "./route.ts";

const CODEX_COORDINATOR = "00000000-0000-4000-8000-000000000004";

function setup(route: unknown): Layout {
  const layout = loadLayout(makeFixture().root);
  const input = registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">;
  createRegistry(TEST_CLOCK, layout, input);
  updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
    draft.roles["game-coordinator"]!.conversations.codex = CODEX_COORDINATOR;
  });
  writeFileSync(layout.routeFile, JSON.stringify(route));
  return layout;
}

const ROUTE = {
  host: "archies-dog-walks",
  recipient: "game-coordinator",
  schema: 3,
  state: "active",
  targets: ["archies-dog-walks/tech", "archies-dog-walks/art"],
};

describe("role-name route", () => {
  it("refuses every malformed route", () => {
    const changes: [string, Record<string, unknown>][] = [
      ["an unknown role", { targets: ["archies-dog-walks/qa"] }],
      ["an unknown host", { host: "other-game" }],
      ["duplicate targets", { targets: ["art-kit", "art-kit"] }],
      ["retired schema 1", { schema: 1 }],
      ["an unknown key", { extra: "game-coordinator" }],
    ];
    for (const [name, change] of changes) {
      const layout = setup({ ...ROUTE, ...change });
      expect(() => readRoleRoute(layout), name).toThrow(RouteError);
    }
  });

  it("refuses an active route that targets its recipient", () => {
    const layout = setup({ ...ROUTE, targets: ["game-coordinator", "archies-dog-walks/tech"] });
    const route = readRoleRoute(layout)!;
    expect(() => routeRecipient(layout, route)).toThrow(
      "active route targets must not include the recipient game-coordinator",
    );
  });
});

describe("routeRecipient host configuration", () => {
  it("uses the explicit recipient even when reports are malformed", () => {
    const layout = setup(ROUTE);
    const route = readRoleRoute(layout)!;
    const config = projectConfig("Archie");
    (config.deploy as Record<string, unknown>).futureSetting = true;
    const file = gameLayout(layout, ROUTE.host).configFile;
    writeFixtureJson(file, config);
    expect(routeRecipient(layout, route)).toBe("game-coordinator");
    (config.reports as Record<string, unknown>).workerParents = "game-coordinator";
    writeFixtureJson(file, config);
    expect(routeRecipient(layout, route)).toBe("game-coordinator");
  });
});

describe("app review routes", () => {
  function appRoute(recipient: string): Layout {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      apps: {
        "example-app": {
          name: "Example",
          path: "../archies-dog-walks",
          roles: ["operator"],
        },
        "another-app": {
          name: "Another",
          path: "../chibis-way-home",
          roles: ["auditor"],
        },
      },
      kits: {},
      schema: 1,
      sharedRoles: ["workspace-reviewer"],
      timezone: "UTC",
      wakeMinutes: [30],
    });
    const layout = loadLayout(root);
    const app = appLayout(layout, "example-app");
    writeFixtureJson(app.configFile, {
      ...projectConfig("Example"),
      reports: { project: "Example", recipient, scheduledTicks: true, workerParents: ["operator"] },
    });
    mkdirSync(layout.varDir, { recursive: true });
    writeFixtureJson(layout.routeFile, {
      host: app.id,
      recipient,
      schema: 3,
      state: "active",
      targets: [],
    });
    return layout;
  }

  it("runs an active route for a single app role without additional targets", () => {
    const layout = appRoute("operator");
    const route = readRoleRoute(layout)!;
    expect(route.targets).toEqual([]);
    expect(routeRecipient(layout, route)).toBe("operator");
  });

  it("refuses a configured recipient from another app", () => {
    const layout = appRoute("auditor");
    const route = readRoleRoute(layout)!;
    expect(() => routeRecipient(layout, route)).toThrow(
      "the route recipient auditor is not a role in app example-app or sharedRoles",
    );
  });

  it("accepts an explicitly shared workspace recipient", () => {
    const layout = appRoute("workspace-reviewer");
    expect(routeRecipient(layout, readRoleRoute(layout)!)).toBe("workspace-reviewer");
  });

  it("uses the direct recipient with no Delivery configuration", () => {
    const layout = appRoute("auditor");
    const app = appLayout(layout, "example-app");
    rmSync(app.configFile);
    const route = {
      host: app.id,
      recipient: "operator",
      schema: 3,
      state: "active",
      targets: [],
    };
    writeFixtureJson(layout.routeFile, route);
    expect(readRoleRoute(layout)).toEqual(route);
    expect(routeRecipient(layout, readRoleRoute(layout)!)).toBe("operator");

    writeFixtureJson(layout.routeFile, { ...route, recipient: "auditor" });
    expect(() => routeRecipient(layout, readRoleRoute(layout)!)).toThrow(
      "the route recipient auditor is not a role in app example-app or sharedRoles",
    );

    writeFixtureJson(layout.routeFile, { ...route, targets: ["operator"] });
    expect(() => routeRecipient(layout, readRoleRoute(layout)!)).toThrow(
      "active route targets must not include the recipient operator",
    );
  });
});

describe("configuredReviewRecipient", () => {
  it("takes the events recipient and ignores Delivery Kit 14 reports", () => {
    const { root } = makeFixture();
    const config = coordinatorConfig();
    const apps = config.apps as Record<string, Record<string, unknown>>;
    const events = { path: "var/bus", recipient: "archies-dog-walks/tech", workerParents: [] };
    apps["archies-dog-walks"] = { ...apps["archies-dog-walks"], events };
    writeFixtureJson(join(root, "coordination-kit.json"), config);
    const layout = loadLayout(root);
    const deliveryKit14 = { reports: { scheduledTicks: true }, schema: 1 };
    writeFixtureJson(gameLayout(layout, "archies-dog-walks").configFile, deliveryKit14);
    writeFixtureJson(gameLayout(layout, "chibis-way-home").configFile, deliveryKit14);
    expect(configuredReviewRecipient(layout, "archies-dog-walks")).toBe("archies-dog-walks/tech");
    expect(() => configuredReviewRecipient(layout, "chibis-way-home")).toThrow(
      "the route host chibis-way-home has no readable reports.recipient",
    );
  });

  it("refuses an events recipient from another app", () => {
    const { root } = makeFixture();
    const config = coordinatorConfig();
    const apps = config.apps as Record<string, Record<string, unknown>>;
    const events = { path: "var/bus", recipient: "chibis-way-home/tech", workerParents: [] };
    apps["archies-dog-walks"] = { ...apps["archies-dog-walks"], events };
    writeFixtureJson(join(root, "coordination-kit.json"), config);
    expect(() => configuredReviewRecipient(loadLayout(root), "archies-dog-walks")).toThrow(
      "is not a role in app archies-dog-walks or sharedRoles",
    );
  });
});
