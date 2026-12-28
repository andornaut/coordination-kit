import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Io } from "../../core/cli/io.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import { harnessExtension } from "./pi.ts";

function io(
  entry?: string,
  env: NodeJS.ProcessEnv = {},
): Io & { errors: string[]; output: string[] } {
  const errors: string[] = [];
  const output: string[] = [];
  return {
    cwd: "/",
    ...(entry === undefined ? {} : { entry }),
    env,
    err: (text) => void errors.push(text),
    errors,
    out: (text) => void output.push(text),
    output,
  };
}

describe("harness extension", () => {
  it("prints the absolute path of what each harness loads beside the running CLI", () => {
    const base = scratchDirectory("coordination-kit-package-");
    const entry = join(base, "dist", "cli.js");
    for (const path of ["extensions/pi.ts", "extensions/pi-roam/plugin.json"]) {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), "");
    }
    for (const [harness, path] of [
      ["pi", "extensions/pi.ts"],
      ["pi-roam", "extensions/pi-roam"],
    ] as const) {
      const caller = io(entry);
      expect(harnessExtension(caller, base, [harness])).toBe(EXIT_OK);
      expect(caller.output).toEqual([`${join(base, path)}\n`]);
    }
  });

  it("refuses a missing file and an unknown harness", () => {
    const caller = io(join(scratchDirectory("coordination-kit-package-"), "dist", "cli.js"));
    expect(harnessExtension(caller, "/", ["pi"])).toBe(EXIT_REFUSED);
    expect(caller.errors.join("")).toBe("coordination-kit: extension-unavailable\n");
    const unknown = io();
    expect(harnessExtension(unknown, "/", ["codex"])).toBe(EXIT_USAGE);
    expect(unknown.errors.join("")).toContain("coordination-kit: HARNESS must be pi or pi-roam\n");
  });
});
