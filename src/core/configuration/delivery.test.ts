import { describe, expect, it } from "vitest";

import { makeFixture, projectConfig, writeFixtureJson } from "../testFixtures.ts";
import { ValidationError } from "../validate.ts";
import { gameRecipients, validateProjectConfig, validateReportsConfig } from "./delivery.ts";
import { gameLayout, loadLayout } from "./layout.ts";

type Json = Record<string, unknown>;

const DELIVERY_SECTIONS = ["git", "schedule", "gate", "resources", "ci", "deploy"];

function issuesFor(
  mutate: (config: Json) => void,
  validate: (value: unknown) => unknown = validateProjectConfig,
): readonly string[] {
  const config = projectConfig("Archie");
  mutate(config);
  try {
    validate(config);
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

describe("validateProjectConfig", () => {
  it("accepts the documented game configuration", () => {
    expect(validateProjectConfig(projectConfig("Archie")).gate.install).toBe("npm ci");
  });

  it("requires explicit integer memory in MiB from 6 through 8192", () => {
    for (const memoryMiB of [6, 8192]) {
      expect(issuesFor((config) => (section(config, "resources").memoryMiB = memoryMiB))).toEqual(
        [],
      );
    }
    for (const memoryMiB of [undefined, 0, -1, 1, 5, 1.5, 8193, "4096", null, NaN, Infinity]) {
      const issues = issuesFor((config) => {
        const resources = section(config, "resources");
        if (memoryMiB === undefined) {
          delete resources.memoryMiB;
        } else {
          resources.memoryMiB = memoryMiB;
        }
      });
      expect(
        issues.some((issue) => issue.startsWith("/resources/memoryMiB:")),
        String(memoryMiB),
      ).toBe(true);
    }
  });

  it("rejects each invalid field at its JSON pointer", () => {
    const rows: [string, (c: Json) => unknown, string][] = [
      [
        "conversation IDs",
        (c: Json) => (section(c, "reports").recipient = "00000000-0000-4000-8000-000000000001"),
        "/reports/recipient",
      ],
      ["absolute paths", (c: Json) => (section(c, "git").remote = "/srv/remote"), "/git/remote"],
      ["secret-like keys", (c: Json) => (section(c, "deploy").apiToken = "x"), "/deploy/apiToken"],
      [
        "inline secrets",
        (c: Json) => (section(c, "gate").install = "NPM_TOKEN=x npm ci"),
        "/gate/install",
      ],
      ["unknown keys", (c: Json) => (c.repo = "../game"), "/repo"],
      [
        "unknown delivery keys",
        (c: Json) => (section(c, "deploy").futureSetting = true),
        "/deploy/futureSetting",
      ],
      [
        "the removed maxWorkers key",
        (c: Json) => (section(c, "resources").maxWorkers = 4),
        "/resources/maxWorkers",
      ],
      ["more than four CPUs", (c: Json) => (section(c, "resources").cpus = 5), "/resources/cpus"],
      [
        "a load limit above 30",
        (c: Json) => (section(c, "resources").loadLimit = 31),
        "/resources/loadLimit",
      ],
      [
        "invalid departure minutes",
        (c: Json) => (section(c, "schedule").departures = ["60"]),
        "/schedule/departures/0",
      ],
      [
        "unknown time zones",
        (c: Json) => (section(c, "schedule").timezone = "Mars/Base"),
        "/schedule/timezone",
      ],
      ["invalid deploy modes", (c: Json) => (section(c, "deploy").mode = "rsync"), "/deploy/mode"],
      [
        "the retired wrangler deploy mode",
        (c: Json) => (section(c, "deploy").mode = "wrangler"),
        "/deploy/mode",
      ],
      [
        "invalid skip patterns",
        (c: Json) => (section(c, "deploy").skipPattern = "("),
        "/deploy/skipPattern",
      ],
      [
        "duplicate step names",
        (c: Json) =>
          (section(c, "gate").steps = [
            { name: "a", run: "x" },
            { name: "a", run: "y" },
          ]),
        "/gate/steps/1/name",
      ],
      [
        "empty required CI names",
        (c: Json) => (section(c, "ci").requiredNames = []),
        "/ci/requiredNames",
      ],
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

describe("validateReportsConfig", () => {
  it("accepts a schema-1 reports-only file while the full validator requires delivery sections", () => {
    const { reports, schema } = projectConfig("Archie");
    const config = { reports, schema };
    expect(validateReportsConfig(config)).toBe(config);
    expect(() => validateProjectConfig(config)).toThrow("/deploy: is required");
  });

  it("accepts an absent legacy project and validates it when present", () => {
    const absent = issuesFor(
      (config) => delete section(config, "reports").project,
      validateReportsConfig,
    );
    expect(absent).toEqual([]);
    expect(issuesFor(() => {}, validateReportsConfig)).toEqual([]);
    for (const project of ["", 123, undefined]) {
      const issues = issuesFor((config) => {
        section(config, "reports").project = project;
      }, validateReportsConfig);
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
      }, validateReportsConfig),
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
      const issues = issuesFor(mutate, validateReportsConfig);
      expect(
        issues.some((issue) => issue.startsWith(`${pointer}:`)),
        `${label}: ${issues.join("\n")}`,
      ).toBe(true);
    }
  });
});

describe("gameRecipients", () => {
  it("reads a reports-only file and refuses malformed reports", () => {
    const layout = loadLayout(makeFixture().root);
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
