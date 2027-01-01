import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { GitError, type GitRunner } from "../core/git.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import { callerWorktree, itemWorktree, removalCommand } from "./worktree.ts";

const id = "00000000-0000-4000-8000-000000000001";

const unexpectedGit: GitRunner = () => {
  throw new Error("unexpected Git call");
};

it("returns no caller worktree only at a missing path or outside Git", () => {
  const root = realpathSync(scratchDirectory("ck-caller-"));
  expect(callerWorktree({ cwd: join(root, "missing"), git: unexpectedGit })).toBeNull();
  const outside: GitRunner = () => {
    throw new GitError(
      "git-failed: fatal: not a git repository (or any of the parent directories): .git",
      128,
    );
  };
  expect(callerWorktree({ cwd: root, git: outside })).toBeNull();
});

it("refuses an unexpected caller Git failure instead of selecting the primary checkout", () => {
  const root = realpathSync(scratchDirectory("ck-caller-"));
  const failure = new GitError("git-failed: fatal: bad revision", 128);
  const broken: GitRunner = () => {
    throw failure;
  };
  expect(() => callerWorktree({ cwd: root, git: broken })).toThrow(
    expect.objectContaining({ code: "project-git-failed", reason: failure.message }),
  );
});

it("does not mistake a checkout's internal path failure for a missing caller worktree", () => {
  const root = realpathSync(scratchDirectory("ck-caller-"));
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  const loop = join(root, "loop");
  symlinkSync("loop", loop);
  for (const [top, code] of [
    [join(root, "missing"), "ENOENT"],
    [loop, "ELOOP"],
  ] as const) {
    const git: GitRunner = () => `${top}\n${join(checkout, ".git")}\n`;
    expect(() => callerWorktree({ cwd: checkout, git })).toThrow(
      expect.objectContaining({
        code: "project-git-failed",
        reason: expect.stringContaining(code),
      }),
    );
  }
});

it("distinguishes a confirmed missing item branch from Git failures", () => {
  const checkout = realpathSync(scratchDirectory("ck-item-"));
  const missing: GitRunner = () => {
    throw new GitError("git-failed: fatal: missing", 1);
  };
  expect(itemWorktree(missing, { checkout }, id)).toEqual({ branch: null, worktree: null });

  for (const failure of [
    new Error("bad revision"),
    new GitError("git-failed: fatal: bad revision", 128),
  ]) {
    const broken: GitRunner = () => {
      throw failure;
    };
    expect(() => itemWorktree(broken, { checkout }, id)).toThrow(
      expect.objectContaining({ code: "project-git-failed", reason: failure.message }),
    );
  }
});

it("counts a listed item worktree whose folder is missing as none", () => {
  const root = realpathSync(scratchDirectory("ck-item-"));
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  const missing = join(root, "missing");
  const git: GitRunner = (_cwd, args) => {
    if (args[0] === "rev-parse") {
      return "";
    }
    if (args[0] === "worktree") {
      return `worktree ${missing}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/${id}\n`;
    }
    throw new Error(`unexpected Git args: ${args.join(" ")}`);
  };
  expect(itemWorktree(git, { checkout }, id)).toEqual({ branch: id, worktree: null });
});

it("refuses an item worktree filesystem failure instead of reporting it as absent", () => {
  const root = realpathSync(scratchDirectory("ck-item-"));
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  const loop = join(root, "loop");
  symlinkSync("loop", loop);
  const git: GitRunner = (_cwd, args) => {
    if (args[0] === "rev-parse") {
      return "";
    }
    if (args[0] === "worktree") {
      return `worktree ${loop}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/${id}\n`;
    }
    throw new Error(`unexpected Git args: ${args.join(" ")}`);
  };
  expect(() => itemWorktree(git, { checkout }, id)).toThrow(
    expect.objectContaining({
      code: "project-git-failed",
      reason: expect.stringContaining("ELOOP"),
    }),
  );
});

it("does not print a removal command when the second worktree listing fails", () => {
  const checkout = realpathSync(scratchDirectory("ck-remove-"));
  const failure = new GitError("git-failed: fatal: bad worktree list", 128);
  let listings = 0;
  const git: GitRunner = (_cwd, args) => {
    if (args[0] === "rev-parse") {
      return "";
    }
    if (args[0] === "worktree") {
      listings += 1;
      if (listings === 1) {
        return "";
      }
      throw failure;
    }
    throw new Error(`unexpected Git args: ${args.join(" ")}`);
  };
  expect(() => removalCommand(git, { checkout }, id, "-d")).toThrow(
    expect.objectContaining({ code: "project-git-failed", reason: failure.message }),
  );
});
