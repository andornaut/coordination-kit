import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { ReasonedStoreError } from "../../store/types.ts";
import {
  ensureDirectory,
  ensureWorkFolder,
  regularFile,
  workFolder,
  writeRoleInstructions,
} from "./scaffold.ts";

it("uses fixed labels and actions for path conflicts without echoing supplied paths", () => {
  const root = mkdtempSync(join(tmpdir(), "ck-scaffold-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const directory = join(root, "DO_NOT_PRINT-directory");
  const file = join(root, "DO_NOT_PRINT-file");
  mkdirSync(directory);
  writeFileSync(file, "x");
  const reason = (action: () => unknown): string => {
    try {
      action();
    } catch (error) {
      expect(error).toBeInstanceOf(ReasonedStoreError);
      return (error as ReasonedStoreError).reason;
    }
    throw new Error("expected the path check to fail");
  };
  const fileReason = reason(() => regularFile(directory));
  expect(fileReason).toBe("the managed file is not a regular file: replace it with a regular file");
  expect(fileReason).not.toContain("DO_NOT_PRINT");
  const directoryReason = reason(() => ensureDirectory(file));
  expect(directoryReason).toBe(
    "the managed directory is not a directory: replace it with a directory",
  );
  expect(directoryReason).not.toContain("DO_NOT_PRINT");
});

it("creates a missing keep file only in an empty work directory", () => {
  const root = mkdtempSync(join(tmpdir(), "ck-scaffold-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const folder = join(root, "docs", "work");
  const keep = join(folder, ".gitkeep");
  mkdirSync(folder, { recursive: true });
  const plan = workFolder(root);
  expect(plan.missing).toBe(false);
  expect(plan.keepMissing).toBe(true);
  ensureWorkFolder(plan);
  expect(readFileSync(keep, "utf8")).toBe("");
  writeFileSync(keep, "mine\n");
  const repeat = workFolder(root);
  expect(repeat.keepMissing).toBe(false);
  ensureWorkFolder(repeat);
  expect(readFileSync(keep, "utf8")).toBe("mine\n");
  rmSync(keep);
  writeFileSync(join(folder, "sk-0001.md"), "");
  expect(workFolder(root).keepMissing).toBe(false);
});

it("refuses a symlinked keep entry without changing its target", () => {
  const root = mkdtempSync(join(tmpdir(), "ck-scaffold-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const folder = join(root, "docs", "work");
  const keep = join(folder, ".gitkeep");
  const target = join(root, "target");
  mkdirSync(folder, { recursive: true });
  writeFileSync(target, "target\n");
  symlinkSync(target, keep);
  expect(() => workFolder(root)).toThrow(ReasonedStoreError);
  expect(lstatSync(keep).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("target\n");
});

it("a killed writer's temp file neither counts as content nor stays", () => {
  const root = mkdtempSync(join(tmpdir(), "ck-scaffold-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const folder = join(root, "docs", "work");
  mkdirSync(folder, { recursive: true });
  const leave = (path: string) => {
    writeFileSync(path, "");
    utimesSync(path, Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
  };
  leave(join(folder, `..gitkeep.${2 ** 30}.0123456789ab.tmp`));
  const plan = workFolder(root);
  expect(plan.keepMissing).toBe(true);
  ensureWorkFolder(plan);
  expect(readdirSync(folder)).toEqual([".gitkeep"]);
  // A role's instructions that are complete keep their text and lose the leftover beside them.
  const path = join(root, "role.md");
  writeFileSync(path, "mine\n");
  const stale = join(root, `.role.md.${2 ** 30}.0123456789ab.tmp`);
  leave(stale);
  writeRoleInstructions([{ action: "preserve", address: "a/b", path }]);
  expect(existsSync(stale)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe("mine\n");
});
