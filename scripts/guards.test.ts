// The host-side guards of check-source.ts and pack.ts, exercised without docker.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { copyCheckSource } from "./check-source.ts";
import { validPackArgs } from "./guards.ts";

let root: string;

function git(...args: string[]): void {
  const result = spawnSync(
    "git",
    ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "guards-"));
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

describe("check source lists", () => {
  beforeEach(() => {
    git("init", "-q");
    writeFileSync(join(root, ".gitignore"), "ignored/\n");
    writeFileSync(join(root, "tracked.txt"), "one\n");
    writeFileSync(join(root, "gone.txt"), "x\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
  });

  it("copies working files using Git ignores and keeps symlinks without following them", () => {
    mkdirSync(join(root, "former"));
    writeFileSync(join(root, "former", "file"), "tracked\n");
    git("add", "former");
    writeFileSync(join(root, "tracked.txt"), "edited\n");
    unlinkSync(join(root, "gone.txt"));
    writeFileSync(join(root, "new\nfile"), "new\n");
    mkdirSync(join(root, "ignored"));
    writeFileSync(join(root, "ignored", "file"), "ignored\n");
    rmSync(join(root, "former"), { recursive: true });
    symlinkSync("ignored", join(root, "former"));
    git("add", "tracked.txt");
    writeFileSync(join(root, "tracked.txt"), "working bytes\n");

    const destination = mkdtempSync(join(root, "ignored", "check-"));
    copyCheckSource(root, destination);
    expect(readFileSync(join(destination, "tracked.txt"), "utf8")).toBe("working bytes\n");
    expect(readFileSync(join(destination, "new\nfile"), "utf8")).toBe("new\n");
    expect(readlinkSync(join(destination, "former"))).toBe("ignored");
    for (const missing of [".git", "gone.txt", "ignored", "former/file"]) {
      expect(() => readFileSync(join(destination, missing))).toThrow(/ENOENT/);
    }
  });
});

describe("validPackArgs", () => {
  it("requires an exact SHA and a new absolute directory", () => {
    const sha = "0".repeat(40);
    expect(validPackArgs([sha, join(root, "out")])).toBe(true);
    expect(validPackArgs([sha, root])).toBe(false);
    expect(validPackArgs([sha, "relative/out"])).toBe(false);
    expect(validPackArgs(["0".repeat(39), join(root, "out")])).toBe(false);
    expect(validPackArgs([sha])).toBe(false);
    expect(validPackArgs([sha, join(root, "out"), "extra"])).toBe(false);
  });
});
