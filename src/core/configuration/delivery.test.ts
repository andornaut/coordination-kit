import { rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { coordinatorConfig, projectConfig, writeFixtureJson } from "../testFixtures.ts";
import { ValidationError } from "../validate.ts";
import {
  addressedRoles,
  appReportRoles,
  gameRecipients,
  validateReportsConfig,
} from "./delivery.ts";
import { gameLayout, type Layout, loadLayout } from "./layout.ts";
import { makeWorkspaceFixture } from "./testWorkspace.ts";

type Json = Record<string, unknown>;

const DELIVERY_SECTIONS = ["git", "schedule", "gate", "resources", "ci", "deploy"];

function issuesFor(mutate: (config: Json) => void): readonly string[] {
  const config = projectConfig("Archie");
  mutate(config);
  try {
    validateReportsConfig(config);
  } catch (error) {
    if (error instanceof ValidationError) {
      return error.issues;
    }
    throw error;
  }
  return [];
}

function section(config: Json, key: string): Json {
  return config[key] as Json;
}

describe("validateReportsConfig", () => {
  it("accepts a schema-1 reports-only file", () => {
    const { reports, schema } = projectConfig("Archie");
    const config = { reports, schema };
    expect(validateReportsConfig(config)).toBe(config);
  });

  it("accepts an absent legacy project and validates it when present", () => {
    const absent = issuesFor((config) => delete section(config, "reports").project);
    expect(absent).toEqual([]);
    expect(issuesFor(() => {})).toEqual([]);
    for (const project of ["", 123, undefined]) {
      const issues = issuesFor((config) => {
        section(config, "reports").project = project;
      });
      expect(issues.some((issue) => issue.startsWith("/reports/project:"))).toBe(true);
    }
  });

  it("passes every delivery section through unread", () => {
    const full = projectConfig("Archie");
    expect(validateReportsConfig(full)).toBe(full);

    expect(
      issuesFor((config) => {
        for (const key of DELIVERY_SECTIONS) {
          section(config, key).futureSetting = true;
        }
        section(config, "resources").cpus = "many";
        section(config, "deploy").mode = "rsync";
        config.futureSection = { enabled: true };
      }),
    ).toEqual([]);
  });

  it("still refuses a malformed reports section and top-level shape", () => {
    const rows: [string, (c: Json) => unknown, string][] = [
      [
        "an unknown reports key",
        (c: Json) => (section(c, "reports").futureSetting = true),
        "/reports/futureSetting",
      ],
      [
        "a malformed worker parent list",
        (c: Json) => (section(c, "reports").workerParents = "game-coordinator"),
        "/reports/workerParents",
      ],
      [
        "a conversation ID recipient",
        (c: Json) => (section(c, "reports").recipient = "00000000-0000-4000-8000-000000000001"),
        "/reports/recipient",
      ],
      ["a missing reports section", (c: Json) => delete c.reports, "/reports"],
      ["a non-object reports section", (c: Json) => (c.reports = null), "/reports"],
      ["a missing schema", (c: Json) => delete c.schema, "/schema"],
      ["a string schema", (c: Json) => (c.schema = "1"), "/schema"],
      ["another schema", (c: Json) => (c.schema = 2), "/schema"],
      ["a secret-like top-level key", (c: Json) => (c.apiToken = "fixture"), "/apiToken"],
    ];
    for (const [label, mutate, pointer] of rows) {
      const issues = issuesFor(mutate);
      expect(
        issues.some((issue) => issue.startsWith(`${pointer}:`)),
        `${label}: ${issues.join("\n")}`,
      ).toBe(true);
    }
  });
});

describe("addressedRoles", () => {
  it("accepts a reports-only argument and deduplicates roles in order", () => {
    const { reports } = validateReportsConfig(projectConfig("Archie"));
    expect(
      addressedRoles({
        reports: { ...reports, workerParents: ["archie/tech", reports.recipient, "archie/tech"] },
      }),
    ).toEqual([reports.recipient, "archie/tech"]);
  });
});

describe("gameRecipients", () => {
  it("reads a reports-only file and refuses malformed reports", () => {
    const layout = loadLayout(makeWorkspaceFixture().root);
    const games = ["archies-dog-walks", "chibis-way-home"];
    const { reports, schema } = projectConfig("Archie");
    const config = { reports, schema };
    writeFixtureJson(gameLayout(layout, "archies-dog-walks").configFile, config);
    expect(gameRecipients(layout, games)).toEqual(["game-coordinator"]);
    section(config, "reports").workerParents = "game-coordinator";
    writeFixtureJson(gameLayout(layout, "archies-dog-walks").configFile, config);
    expect(() => gameRecipients(layout, games)).toThrow("/reports/workerParents");
  });
});

describe("appReportRoles", () => {
  const GAME = "archies-dog-walks";
  const events = {
    path: "var/apps/archies-dog-walks/bus",
    recipient: "archies-dog-walks/tech",
    workerParents: ["game-coordinator"],
  };
  // Delivery Kit 14 keeps only scheduledTicks in reports.
  const deliveryKit14 = { reports: { scheduledTicks: true }, schema: 1 };

  function withEvents(): Layout {
    const { root } = makeWorkspaceFixture();
    const config = coordinatorConfig();
    const apps = config.apps as Record<string, Json>;
    apps[GAME] = { ...apps[GAME], events };
    writeFixtureJson(join(root, "coordination-kit.json"), config);
    const layout = loadLayout(root);
    writeFixtureJson(gameLayout(layout, GAME).configFile, deliveryKit14);
    return layout;
  }

  it("takes configured events roles without reading delivery-kit.json", () => {
    const layout = withEvents();
    expect(appReportRoles(gameLayout(layout, GAME))).toEqual(events);
    expect(addressedRoles({ reports: appReportRoles(gameLayout(layout, GAME)) })).toEqual([
      "archies-dog-walks/tech",
      "game-coordinator",
    ]);
    expect(gameRecipients(layout, [GAME, "chibis-way-home"])).toEqual([
      "archies-dog-walks/tech",
      "game-coordinator",
    ]);
    rmSync(gameLayout(layout, GAME).configFile);
    expect(appReportRoles(gameLayout(layout, GAME)).recipient).toBe("archies-dog-walks/tech");
  });

  it("falls back to delivery-kit.json reports without events", () => {
    const layout = loadLayout(makeWorkspaceFixture().root);
    const game = gameLayout(layout, GAME);
    expect(game.events).toBeUndefined();
    expect(appReportRoles(game)).toMatchObject({
      recipient: "game-coordinator",
      workerParents: ["game-coordinator"],
    });
    writeFixtureJson(game.configFile, deliveryKit14);
    expect(() => appReportRoles(game)).toThrow("/reports/recipient: is required");
  });
});
