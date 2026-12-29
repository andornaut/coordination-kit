import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture, writeFixtureJson } from "../testFixtures.ts";
import {
  coordinatorProject,
  loadLayout,
  projectAddresses,
  roleAddresses,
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
    expect(() => loadLayout(root)).toThrow("coordination-kit.json: cannot read (ENOENT)");
  });

  it("uses fixed configuration labels without echoing the supplied root", () => {
    const root = join(makeFixture().base, "DO_NOT_PRINT");
    const configFile = join(root, "coordination-kit.json");
    mkdirSync(root);
    const failure = (action: () => unknown): Error => {
      try {
        action();
      } catch (error) {
        return error as Error;
      }
      throw new Error("expected the configuration read to fail");
    };
    const missing = failure(() => loadLayout(root));
    expect(missing).toMatchObject({
      message: "coordination-kit.json: cannot read (ENOENT)",
      name: "ConfigMissing",
      path: configFile,
    });
    expect(missing.message).not.toContain("DO_NOT_PRINT");
    writeFileSync(configFile, "{");
    const invalid = failure(() => loadLayout(root));
    expect(invalid).toMatchObject({
      message: "coordination-kit.json is invalid:\n  /: invalid JSON",
      name: "ConfigInvalid",
    });
    expect(invalid.message).not.toContain("DO_NOT_PRINT");
    rmSync(configFile);
    mkdirSync(configFile);
    const unreadable = failure(() => loadLayout(root));
    expect(unreadable).toMatchObject({ name: "JsonFileError", path: configFile });
    expect(unreadable.message).toMatch(/^coordination-kit\.json: cannot read \(/u);
    expect(unreadable.message).not.toContain("DO_NOT_PRINT");
  });

  it("treats one project at the root as a single-project root", () => {
    const { root } = makeFixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      projects: { dashboard: { path: ".", short: "dash" } },
      schema: 4,
    });
    const layout = loadLayout(root);
    expect(singleProject(layout)).toBe("dashboard");
    expect(singleProjectSettings(layout)?.project).toEqual({
      id: "dashboard",
      roles: ["dashboard"],
    });
  });

  it("says that the user's command can be too old for a configuration that it refuses", () => {
    const { root } = makeFixture();
    const write = (kit: string) =>
      writeFixtureJson(join(root, "coordination-kit.json"), { ...projectConfig, kit, later: 1 });
    write("path");
    expect(() => loadLayout(root)).toThrow(
      /too old for it: \S.* \S+\/releases\/latest .* --global \S+ \S+\/coordination-kit-VERSION\.tgz/u,
    );
    write("pinned");
    expect(() => loadLayout(root)).not.toThrow(/npm install/u);
  });

  it("finds the coordinator at the root by its normalized path", () => {
    const at = (paths: Record<string, string>) =>
      coordinatorProject({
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
