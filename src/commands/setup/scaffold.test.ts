import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { ReasonedStoreError } from "../../store/types.ts";
import { ensureDirectory, regularFile } from "./scaffold.ts";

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
