import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { normaliseRoleList } from "./coordination-cli.ts";
import { ensureWorktree, parseWorktreeList, systemWorktrees } from "./role-worktree.ts";
import { roleEntry } from "./testing/coordination-kit.ts";
import { gitRepository } from "./testing/git.ts";

const app = "/ada";
const roleList = (path = app, branch = "main") =>
  normaliseRoleList({
    revision: 1,
    root: "/games",
    stateDir: "/games/.coordination-kit",
    codexControlSocket: null,
    apps: [
      { app: "ada", path, branch, short: "ada", brief: null },
      {
        app: "games-workspace",
        path: "/games",
        branch: "main",
        short: "games-workspace",
        brief: null,
      },
    ],
    roles: [
      ...["art", "tech"].map((role) =>
        roleEntry(`ada/${role}`, {
          app: "ada",
          role,
          worktree: `${path}/.worktrees/${role}`,
          cwd: `${path}/.worktrees/${role}`,
        }),
      ),
      roleEntry("games-workspace", {
        worktree: "/games/.worktrees/default",
        cwd: "/games/.worktrees/default",
      }),
    ],
  });

test("parses porcelain worktree records with and without a branch", () => {
  assert.deepEqual(
    parseWorktreeList(
      "worktree /ada\0HEAD 1\0branch refs/heads/main\0\0worktree /ada/.worktrees/x\0HEAD 2\0detached\0\0",
    ),
    [
      { path: "/ada", branch: "refs/heads/main" },
      { path: "/ada/.worktrees/x", branch: null },
    ],
  );
});

test("an existing worktree is kept, and a missing one is created on its role branch", () => {
  const list = roleList();
  const git = gitRepository({
    worktrees: { [app]: "refs/heads/main", "/ada/.worktrees/art": "refs/heads/art" },
    branches: ["main", "art", "tech"],
  });
  assert.equal(ensureWorktree(git, list, list.roles["ada/art"]!), null);
  assert.deepEqual(ensureWorktree(git, list, list.roles["ada/tech"]!), {
    action: "created",
    path: "/ada/.worktrees/tech",
    branch: "tech",
  });
  assert.deepEqual(git.calls.slice(1), [
    ["-C", app, "worktree", "list", "--porcelain", "-z"],
    ["-C", app, "show-ref", "--verify", "--quiet", "refs/heads/tech"],
    ["-C", app, "worktree", "add", "/ada/.worktrees/tech", "tech"],
  ]);
});

test("a single-role app's worktree is created on a new default branch from main", () => {
  const list = roleList();
  const git = gitRepository({ worktrees: { "/games": "refs/heads/main" }, branches: ["main"] });
  assert.deepEqual(ensureWorktree(git, list, list.roles["games-workspace"]!), {
    action: "created",
    path: "/games/.worktrees/default",
    branch: "default",
    from: "main",
  });
  assert.deepEqual(git.calls.at(-1), [
    "-C",
    "/games",
    "worktree",
    "add",
    "-b",
    "default",
    "/games/.worktrees/default",
    "main",
  ]);
});

test("a foreign path, a branch checked out elsewhere or a Git failure blocks the role", () => {
  const list = roleList();
  const tech = list.roles["ada/tech"]!;
  const blocked = (state: Parameters<typeof gitRepository>[0], reason: RegExp) => {
    const git = gitRepository(state);
    assert.throws(() => ensureWorktree(git, list, tech), reason);
    assert.equal(
      git.calls.some((args) => args[3] === "add"),
      false,
    );
  };
  blocked(
    { paths: ["/ada/.worktrees/tech"] },
    /\/ada\/\.worktrees\/tech exists but is not a worktree of \/ada/,
  );
  blocked(
    { worktrees: { "/elsewhere": "refs/heads/tech" }, branches: ["tech"] },
    /branch tech is checked out at \/elsewhere/,
  );
  blocked(
    { failures: [{ args: ["worktree", "list"], stderr: "fatal: not a git repository" }] },
    /git worktree list failed in \/ada: fatal: not a git repository/,
  );
  const git = gitRepository({
    failures: [{ args: ["worktree", "add"], stderr: "fatal: invalid reference: main" }],
  });
  assert.throws(
    () => ensureWorktree(git, list, tech),
    /git worktree add failed in \/ada: fatal: invalid reference: main/,
  );
  const pathless = structuredClone(list);
  pathless.apps.ada!.path = null;
  assert.throws(
    () => ensureWorktree(gitRepository(), pathless, tech),
    /app ada has no checkout path/,
  );
});

test("creates worktrees with real Git and leaves existing ones and their branches alone", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "workspace-kit-worktree-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const repo = join(dir, "ada");
  mkdirSync(repo);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // The app's default branch is trunk, so a new role branch starts there.
  git("-c", "init.defaultBranch=trunk", "init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "-m", "first");
  git("branch", "tech");
  git("commit", "--quiet", "--allow-empty", "-m", "second");
  const list = roleList(repo, "trunk");
  const art = list.roles["ada/art"]!;
  const tech = list.roles["ada/tech"]!;

  assert.deepEqual(ensureWorktree(systemWorktrees, list, tech), {
    action: "created",
    path: tech.worktree,
    branch: "tech",
  });
  assert.deepEqual(ensureWorktree(systemWorktrees, list, art), {
    action: "created",
    path: art.worktree,
    branch: "art",
    from: "trunk",
  });
  const head = (path: string) =>
    spawnSync("git", ["-C", path, "log", "-1", "--format=%s %D"], { encoding: "utf8" }).stdout;
  assert.match(head(tech.worktree), /^first HEAD -> tech/);
  assert.match(head(art.worktree), /^second HEAD -> art/);
  const tips = git("for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads");

  // An existing worktree is kept as it is, and nothing moves on a second start.
  assert.equal(ensureWorktree(systemWorktrees, list, tech), null);
  assert.equal(git("for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"), tips);

  rmSync(art.worktree, { recursive: true });
  mkdirSync(art.worktree);
  git("worktree", "prune");
  assert.throws(() => ensureWorktree(systemWorktrees, list, art), /exists but is not a worktree/);
  rmSync(art.worktree, { recursive: true });
  git("worktree", "add", "--quiet", join(dir, "elsewhere"), "art");
  assert.throws(
    () => ensureWorktree(systemWorktrees, list, art),
    /branch art is checked out at .*elsewhere/,
  );
  assert.equal(git("for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"), tips);
});
