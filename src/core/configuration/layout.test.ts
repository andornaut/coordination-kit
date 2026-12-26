import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture, writeFixtureJson } from "../testFixtures.ts";
import {
  loadLayout,
  projectAddresses,
  roleAddresses,
  rootProject,
  singleProject,
  singleProjectSettings,
} from "./layout.ts";

const projectConfig = {
  projects: {
    coordinator: { path: ".", short: "coord" },
    dashboard: {
      defaultRole: "tech",
      name: "Dashboard",
      short: "dash",
      path: "../dashboard",
      roles: ["operator", "tech"],
    },
  },
  schema: 4,
} as const;

describe("layout", () => {
  it("uses canonical paths", () => {
    const { root } = makeFixture();
    const configFile = join(root, "coordination-kit.json");
    const state = join(root, ".coordination-kit");
    writeFixtureJson(configFile, projectConfig);

    const layout = loadLayout(root);
    expect(layout).toMatchObject({
      configFile,
      registryFile: join(state, "registry.json"),
      varDir: state,
    });
    expect(roleAddresses(layout.config)).toEqual([
      "coordinator",
      "dashboard/operator",
      "dashboard/tech",
    ]);
    expect(projectAddresses(layout.config, "dashboard")).toEqual([
      "dashboard/operator",
      "dashboard/tech",
    ]);
    expect(singleProject(layout)).toBeNull();
    expect(existsSync(layout.varDir)).toBe(false);
  });

  it("requires the canonical config even if config.json exists", () => {
    const { root } = makeFixture();
    renameSync(join(root, "coordination-kit.json"), join(root, "config.json"));
    expect(() => loadLayout(root)).toThrow(/coordination-kit\.json.*ENOENT/);
  });

  it("treats one project at the root as a single-project root", () => {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      projects: { dashboard: { path: ".", short: "dash" } },
      review: [],
      schema: 4,
    });
    const layout = loadLayout(root);
    expect(singleProject(layout)).toBe("dashboard");
    expect(singleProjectSettings(layout)?.project).toEqual({
      id: "dashboard",
      roles: ["dashboard"],
    });
  });

  it("finds the root project by its normalized path", () => {
    const at = (paths: Record<string, string>) =>
      rootProject({
        config: {
          projects: Object.fromEntries(
            Object.entries(paths).map(([id, path]) => [
              id,
              {
                defaultRole: id,
                name: id,
                path,
                roles: [id],
                short: id,
                summaries: { maxFileKB: 10, maxTotalKB: 100 },
                workSync: false,
              },
            ]),
          ),
        },
      });
    for (const path of [".", "./", "projects/..", "./projects/../"]) {
      expect(at({ coordinator: path, game: "../game" }), path).toBe("coordinator");
    }
    expect(at({ coordinator: "..", game: "../game" })).toBeNull();
    expect(at({ coordinator: ".", other: "./" })).toBeNull();
    expect(
      singleProject({
        config: {
          projects: {
            only: {
              defaultRole: "only",
              name: "only",
              path: "./",
              roles: ["only"],
              short: "only",
              summaries: { maxFileKB: 10, maxTotalKB: 100 },
              workSync: false,
            },
          },
        },
      }),
    ).toBe("only");
  });
});
