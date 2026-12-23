import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { systemGit } from "./git.ts";

describe("the system Git runner", () => {
  it("tells a missing working directory from a missing git program", () => {
    const base = mkdtempSync(join(tmpdir(), "git-runner-"));
    try {
      const missing = join(base, "gone");
      expect(() => systemGit(process.env)(missing, ["status"])).toThrow(
        `git-directory-missing: ${missing}`,
      );
      expect(() => systemGit({ PATH: base })(base, ["status"])).toThrow(/^git-unavailable: /u);
    } finally {
      rmSync(base, { force: true, recursive: true });
    }
  });
});
