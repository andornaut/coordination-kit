import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { scratchDirectory } from "../testFixtures.ts";
import { isBelowParent, readUserConfig } from "./userConfig.ts";

/** A home folder that is the user's for the test, and the text that a file in it gets. */
function user() {
  const home = realpathSync(scratchDirectory("user-"));
  const file = join(home, ".config/coordination-kit/config.json");
  mkdirSync(join(home, ".config/coordination-kit"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  const write = (value: unknown, path = file) => {
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  };
  return { file, home, write };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("reads the file in XDG_CONFIG_HOME, else in ~/.config, and an absent one sets nothing", () => {
  const { file, home, write } = user();
  expect(readUserConfig()).toEqual({
    autoUpdate: true,
    launch: {},
    path: file,
    searchPath: [],
    trustedParents: [],
  });
  const [src, other] = [join(home, "src"), join(home, "other")];
  mkdirSync(join(other, "coordination-kit"), { recursive: true });
  mkdirSync(src);
  write({ schema: 1, trustedParents: [`${src}/`, join(home, "missing")] });
  expect(readUserConfig().trustedParents).toEqual([src]);
  vi.stubEnv("XDG_CONFIG_HOME", "other");
  expect(readUserConfig().trustedParents).toEqual([src]);
  vi.stubEnv("XDG_CONFIG_HOME", other);
  expect(readUserConfig().trustedParents).toEqual([]);
  write({ launch: { mode: "bypass" } }, join(other, "coordination-kit/config.json"));
  expect(readUserConfig().launch).toEqual({ mode: "bypass" });
});

it("refuses a file that is not valid, with its path and the cause", () => {
  const { file, home, write } = user();
  symlinkSync(home, join(home, "link"));
  const held = "/trustedParents/0: must not be the home folder or one that holds it";
  const workspaceOnly = "describes one workspace; set it in coordination-kit.json";
  for (const [value, cause] of [
    ["{", "/: invalid JSON"],
    [[], "/: must be an object"],
    [{ schema: 2 }, "/schema: must be 1"],
    [{ trusted: [] }, "/trusted: unknown key"],
    [{ autoUpdate: "no" }, "/autoUpdate: must be a boolean"],
    [{ trustedParents: "/src" }, "/trustedParents: must be an array"],
    [{ trustedParents: ["src"] }, "/trustedParents/0: must be an absolute path"],
    [{ trustedParents: [7] }, "/trustedParents/0: must be a non-empty string"],
    ...["/", home, `${home}/`, join(home, ".."), join(home, "link")].map((path) => [
      { trustedParents: [path] },
      held,
    ]),
    [{ searchPath: "/opt" }, "/searchPath: must be an array"],
    ...["bin", "~/bin", "/a:/b"].map((folder) => [
      { searchPath: [folder] },
      "/searchPath/0: must be an absolute path without a colon",
    ]),
    [{ review: { required: true } }, "/review/required: unknown key"],
    [{ plan: { required: true } }, "/plan: unknown key"],
    [{ launch: { mode: "x" } }, "/launch/mode: must be one of auto, bypass"],
    [{ launch: { delivery: {} } }, `/launch/delivery: ${workspaceOnly}`],
  ] as [unknown, string][]) {
    write(value);
    expect(readUserConfig).toThrow(`${file}: ${cause}`);
  }
});

it("refuses a file that is not the user's alone to write", () => {
  const { file, home, write } = user();
  write({});
  for (const mode of [0o620, 0o602]) {
    chmodSync(file, mode);
    expect(readUserConfig).toThrow(`${file}: writable by group or others`);
  }
  rmSync(file);
  write({}, join(home, "elsewhere.json"));
  symlinkSync(join(home, "elsewhere.json"), file);
  expect(readUserConfig).toThrow(`${file}: not a regular file`);
  rmSync(file);
  mkdirSync(file);
  expect(readUserConfig).toThrow(`${file}: not a regular file`);
});

it("counts only an existing directory strictly below a parent, by its real path", () => {
  const { home } = user();
  const [parent, outside] = [join(home, "a/b"), join(home, "a/bc")];
  const worktree = join(parent, "kit/.worktrees/ck-0001");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(outside, "kit"), { recursive: true });
  symlinkSync(outside, join(parent, "out"));
  symlinkSync(parent, join(home, "in"));
  const below = (path: string) => isBelowParent(path, [parent]);
  for (const path of [join(parent, "kit"), worktree, join(home, "in/kit")]) {
    expect(below(path), path).toBe(true);
  }
  const others = ["out", "out/kit", "missing"].map((name) => join(parent, name));
  for (const path of [parent, outside, ...others]) {
    expect(below(path), path).toBe(false);
  }
});
