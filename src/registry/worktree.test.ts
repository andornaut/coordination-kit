import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import { TEST_GIT } from "../core/testFixtures.ts";
import { roleDirectories, roleWorkingDirectory, worktreeName } from "./worktree.ts";

/** A workspace root with apps beside it, in their own repositories or in the root's. */
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "role-worktrees-")));
  const root = join(base, "workspace");
  mkdirSync(join(root, "monorepo/ada"), { recursive: true });
  mkdirSync(join(base, "game"));
  TEST_GIT(root, ["init", "-q", "-b", "main"]);
  TEST_GIT(join(base, "game"), ["init", "-q", "-b", "main"]);
  const config = validateConfig({
    apps: {
      ada: { defaultRole: "tech", path: "monorepo/ada", roles: ["art", "tech"] },
      game: { defaultRole: "tech", path: "../game", roles: ["art", "tech"] },
      kit: { path: "../kit" },
      workspace: { path: "." },
    },
    schema: 2,
  });
  return { base, config, root };
}

describe("role worktrees", () => {
  it("names a role's worktree after the role, and a single-role app's after default", () => {
    expect(worktreeName("game/tech")).toBe("tech");
    expect(worktreeName("kit")).toBe("default");
  });

  it("derives each role's worktree under its app's directory", () => {
    const { base, config, root } = fixture();
    const directories = (role: string) => roleDirectories(TEST_GIT, root, config, role);
    expect(directories("game/tech")).toEqual({
      app: join(base, "game"),
      cwd: join(base, "game/.worktrees/tech"),
      worktree: join(base, "game/.worktrees/tech"),
    });
    expect(directories("workspace")).toEqual({
      app: root,
      cwd: join(root, ".worktrees/default"),
      worktree: join(root, ".worktrees/default"),
    });
    // An app outside any repository, or missing, works at its worktree's root.
    expect(directories("kit")).toMatchObject({ cwd: join(base, "kit/.worktrees/default") });
  });

  it("keeps a monorepo app's subdirectory inside the role's worktree", () => {
    const { config, root } = fixture();
    expect(roleDirectories(TEST_GIT, root, config, "ada/art")).toEqual({
      app: join(root, "monorepo/ada"),
      cwd: join(root, "monorepo/ada/.worktrees/art/monorepo/ada"),
      worktree: join(root, "monorepo/ada/.worktrees/art"),
    });
  });

  it("propagates a Git failure other than an app outside any repository", () => {
    const { config, root } = fixture();
    const broken = () => {
      throw new Error("git-unavailable");
    };
    expect(() => roleDirectories(broken, root, config, "game/art")).toThrow("git-unavailable");
  });

  it("works in the app's directory until the role's worktree exists", () => {
    const { base, config, root } = fixture();
    expect(roleWorkingDirectory(TEST_GIT, root, config, "game/art")).toBe(join(base, "game"));
    mkdirSync(join(base, "game/.worktrees/art"), { recursive: true });
    expect(roleWorkingDirectory(TEST_GIT, root, config, "game/art")).toBe(
      join(base, "game/.worktrees/art"),
    );
  });
});
