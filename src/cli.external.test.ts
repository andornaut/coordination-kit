import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { expect, it } from "vitest";

import { main } from "./cli.ts";

const CALLER = "c4255cca-cbb5-4ee3-ad32-a3efb030088b";

function files(root: string, prefix = ""): Record<string, Buffer> {
  const result: Record<string, Buffer> = {};
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    if (entry.name === ".git") {
      continue;
    }
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) {
      Object.assign(result, files(root, path));
    } else {
      result[path] = readFileSync(join(root, path));
    }
  }
  return result;
}

function fixture(scratch: string) {
  const repo = join(scratch, "source");
  const linked = join(scratch, "linked");
  const data = join(scratch, "data");
  const env = {
    PATH: process.env.PATH,
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    XDG_DATA_HOME: data,
    CODEX_THREAD_ID: CALLER,
  };

  function git(cwd: string, ...args: string[]) {
    return execFileSync("git", args, { cwd, env });
  }

  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test Maintainer");
  git(repo, "config", "user.email", "maintainer@example.test");
  writeFileSync(join(repo, "tracked.txt"), "original\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "Initial fixture");
  git(repo, "worktree", "add", "-b", "linked", linked);
  writeFileSync(join(repo, "tracked.txt"), "staged\n");
  git(repo, "add", "tracked.txt");
  writeFileSync(join(repo, "tracked.txt"), "unstaged\n");
  writeFileSync(join(linked, "untracked.txt"), "linked work in progress\n");

  function snapshot() {
    return [repo, linked].map((cwd) => ({
      files: files(cwd),
      head: git(cwd, "symbolic-ref", "HEAD"),
      status: git(cwd, "status", "--porcelain=v1", "--untracked-files=all"),
      refs: git(cwd, "for-each-ref", "--format=%(refname) %(objectname)"),
      config: readFileSync(join(repo, ".git", "config")),
      gitFiles: files(join(repo, ".git")),
      index: readFileSync(
        git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index").toString().trim(),
      ),
    }));
  }

  async function invoke(cwd: string, args: string[], externalRoot?: string) {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd,
        env: { ...env, COORDINATION_KIT_EXTERNAL_ROOT: externalRoot },
        out: (value) => {
          out += value;
        },
        err: (value) => {
          err += value;
        },
      },
      args,
    );
    return { code, out, err };
  }

  return { repo, linked, data, snapshot, invoke };
}

it.each(["default", "explicit", "environment"] as const)(
  "keeps external installation and task state outside both source checkouts (%s root)",
  async (selection) => {
    const scratch = mkdtempSync(join(tmpdir(), "ck-external-cli-"));
    try {
      const { data, invoke, linked, repo, snapshot } = fixture(scratch);
      const before = snapshot();
      const projects = join(data, "coordination-kit", "projects");
      const custom = join(scratch, "external");
      const flags = selection === "explicit" ? ["--external-root", custom] : [];
      const fallback = selection === "default" ? undefined : join(scratch, "fallback");
      const externalEnv = selection === "environment" ? custom : fallback;
      const run = (cwd: string, ...args: string[]) => invoke(cwd, [...args, ...flags], externalEnv);
      const ok = async (cwd: string, ...args: string[]) => {
        const result = await run(cwd, ...args);
        expect(result, args.join(" ")).toMatchObject({ code: 0, err: "" });
        return result.out;
      };
      const init = [
        "init",
        "--external",
        "--project",
        "fixture",
        "--role",
        "maintainer",
        "--review",
        "off",
      ];

      expect(await run(repo, ...init, "--preview")).toMatchObject({
        code: 2,
        err: expect.stringContaining("--preview is unavailable for external installs"),
      });
      expect(existsSync(data)).toBe(false);
      expect(existsSync(custom)).toBe(false);
      expect(snapshot()).toEqual(before);

      await ok(repo, ...init);
      let external = custom;
      if (selection === "default") {
        const keys = readdirSync(projects);
        expect(keys).toHaveLength(1);
        external = join(projects, keys[0]!);
      } else {
        expect(existsSync(projects)).toBe(false);
      }
      expect(existsSync(join(external, "AGENTS.md"))).toBe(true);
      if (fallback !== undefined) {
        expect(existsSync(fallback)).toBe(false);
      }

      await ok(
        repo,
        "project",
        "register",
        "--role",
        "maintainer",
        "--harness",
        "codex",
        "--native-id",
        CALLER,
      );
      const session = JSON.parse(await ok(linked, "session", "start"));
      expect(session.checkpoint.startsWith(external + sep)).toBe(true);

      const id = "private-fixture";
      const title = "External-only fixture task";
      await ok(
        linked,
        "task",
        "propose",
        id,
        "--title",
        title,
        "--scope",
        "Verify private task storage",
      );
      expect(await ok(repo, "task", "list")).toContain(id);
      expect(await ok(linked, "task", "show", id)).toContain(title);
      await ok(linked, "task", "approve", id, "--approval", "chat:fixture-approval");
      await ok(linked, "task", "start", id);
      const workFile = JSON.parse(await ok(linked, "task", "work-file", id, "--write"));
      expect(workFile.path.startsWith(external + sep)).toBe(true);
      expect(readFileSync(workFile.path, "utf8")).toContain(title);

      const sync = await run(linked, "work", "sync");
      expect(sync.code).not.toBe(0);
      expect(sync.err).toMatch(/work sync is unavailable/i);
      expect(snapshot()).toEqual(before);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
