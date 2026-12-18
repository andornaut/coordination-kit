import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadLayout } from "../core/configuration/layout.ts";
import {
  coordinatorConfig,
  makeFixture,
  registryInput,
  TEST_CLOCK,
  writeFixtureJson,
} from "../core/testFixtures.ts";
import type { Registry } from "../registry/schema.ts";
import { createRegistry } from "../registry/store.ts";
import { roleListCommand } from "./roleList.ts";

describe("role list state", () => {
  it("refuses a removed appStateRoot and creates no folder for it", async () => {
    const { root } = makeFixture();
    createRegistry(
      TEST_CLOCK,
      loadLayout(root),
      registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
    );
    writeFixtureJson(join(root, "coordination-kit.json"), {
      ...coordinatorConfig(),
      appStateRoot: "var",
    });
    let out = "";
    let err = "";
    const io = {
      cwd: root,
      env: {},
      err: (text: string) => {
        err += text;
      },
      out: (text: string) => {
        out += text;
      },
    };

    expect(await roleListCommand(io, root, [])).toBe(3);
    expect(out).toBe("");
    expect(err).toContain('"error":"config-invalid"');
    expect(err).toContain(".delivery-kit/");
    expect(existsSync(join(root, "var"))).toBe(false);
  });
});
