import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Io } from "../core/cli/io.ts";
import { MANAGED_SKILLS, syncJoinedSkills } from "./managedSkills.ts";

const SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
const LIFECYCLE = `${SKILLS}/coordination-lifecycle/SKILL.md`;
const GIT_ENV = {
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: tmpdir(),
};

function put(path: string, bytes: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...GIT_ENV, PATH: process.env.PATH },
  });
}

/** A repository at `scratch/repo` whose app is `root`, the repository itself unless `app` names a subdirectory. */
function fixture(app = "") {
  const scratch = mkdtempSync(join(tmpdir(), "managed-skills-"));
  const repo = join(scratch, "repo");
  const root = join(repo, app);
  mkdirSync(root, { recursive: true });
  git(repo, "init", "-q", "--initial-branch=main");
  const io: Io = {
    cwd: root,
    env: { ...GIT_ENV, PATH: process.env.PATH },
    err: () => {},
    out: () => {},
  };
  return { io, repo, root, scratch };
}

/** An installed kit whose bundled skills are `files`, keyed by skill name. */
function kit(scratch: string, io: Io, files: Record<string, Record<string, string>>): Io {
  for (const name of MANAGED_SKILLS) {
    for (const [file, bytes] of Object.entries(files[name] ?? { "SKILL.md": `${name}\n` })) {
      put(join(scratch, "kit", "skills", name, file), bytes);
    }
  }
  return { ...io, entry: join(scratch, "kit", "dist", "cli.js") };
}

describe("managed skill sync", () => {
  it("installs each skill once with a Claude link, keeps both untracked and removes retired copies", () => {
    const { io, repo, root } = fixture();
    put(join(root, SKILLS, "agent-cleanup", "SKILL.md"), "retired\n");
    put(join(root, CLAUDE_SKILLS, "coordination-status", "SKILL.md"), "retired\n");
    put(join(root, ".codex/skills/coordination-work-review", "SKILL.md"), "retired\n");
    put(join(root, CLAUDE_SKILLS, "coordination-session", "SKILL.md"), "old copy\n");
    put(join(root, CLAUDE_SKILLS, "own-skill", "SKILL.md"), "kept\n");
    expect(syncJoinedSkills(io, root)).toEqual({
      excluded: [
        "/.agents/skills/coordination-lifecycle/",
        "/.claude/skills/coordination-lifecycle",
        "/.agents/skills/coordination-session/",
        "/.claude/skills/coordination-session",
      ],
      removed: ["agent-cleanup", "coordination-status", "coordination-work-review"],
      status: "synced",
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([...MANAGED_SKILLS]);
    expect(readdirSync(join(root, CLAUDE_SKILLS)).sort()).toEqual([...MANAGED_SKILLS, "own-skill"]);
    expect(readdirSync(join(root, ".codex/skills"))).toEqual([]);
    for (const name of MANAGED_SKILLS) {
      expect(readlinkSync(join(root, CLAUDE_SKILLS, name))).toBe(`../../${SKILLS}/${name}`);
    }
    expect(readFileSync(join(root, CLAUDE_SKILLS, "coordination-lifecycle/SKILL.md"))).toEqual(
      readFileSync(new URL("../../skills/coordination-lifecycle/SKILL.md", import.meta.url)),
    );
    // Only the user's own skill shows as untracked.
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe(
      "?? .claude/skills/own-skill/SKILL.md\n",
    );
    const excludes = readFileSync(join(repo, ".git/info/exclude"), "utf8");
    expect(syncJoinedSkills(io, root)).toBeNull();
    // A wrong link is repaired, and the exclude file gains nothing twice.
    rmSync(join(root, CLAUDE_SKILLS, "coordination-session"));
    symlinkSync("elsewhere", join(root, CLAUDE_SKILLS, "coordination-session"));
    expect(syncJoinedSkills(io, root)).toEqual({
      excluded: [],
      removed: [],
      status: "synced",
      updated: ["coordination-session"],
    });
    expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toBe(excludes);
  });

  it("excludes an app subdirectory's paths from the repository root once, shared by worktrees", () => {
    const { io, repo, root } = fixture("apps/my game");
    const exclude = join(repo, ".git/info/exclude");
    const before = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    expect(syncJoinedSkills(io, root)).toMatchObject({
      excluded: expect.arrayContaining(["/apps/my game/.agents/skills/coordination-session/"]),
    });
    const after = readFileSync(exclude, "utf8");
    expect(syncJoinedSkills(io, root)).toBeNull();
    expect(readFileSync(exclude, "utf8")).toBe(after);
    expect(after.slice(before.length).trimEnd().split("\n")).toHaveLength(
      2 * MANAGED_SKILLS.length,
    );
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe("");
    // A linked worktree reads the same exclude file from the common Git directory.
    git(repo, "commit", "-q", "--allow-empty", "-m", "Start");
    git(repo, "worktree", "add", "-q", "--detach", join(repo, "..", "linked"));
    const linked = join(repo, "..", "linked", "apps/my game");
    mkdirSync(linked, { recursive: true });
    expect(syncJoinedSkills(io, linked)).toMatchObject({ excluded: [], status: "synced" });
    expect(readFileSync(exclude, "utf8")).toBe(after);
  });

  it("overwrites local edits and drops files the kit no longer bundles", () => {
    const { io, root, scratch } = fixture();
    const folder = join(root, SKILLS, "coordination-lifecycle");
    const installed = kit(scratch, io, {
      "coordination-lifecycle": { "SKILL.md": "v1\n", "reference.md": "detail\n" },
    });
    syncJoinedSkills(installed, root);
    expect(readFileSync(join(folder, "reference.md"), "utf8")).toBe("detail\n");
    writeFileSync(join(root, LIFECYCLE), "local edit\n");
    writeFileSync(join(folder, "notes.md"), "stray\n");
    rmSync(join(scratch, "kit"), { recursive: true });
    const upgraded = kit(scratch, io, { "coordination-lifecycle": { "SKILL.md": "v2\n" } });
    expect(syncJoinedSkills(upgraded, root)).toMatchObject({
      excluded: [],
      updated: ["coordination-lifecycle"],
    });
    expect(readFileSync(join(root, LIFECYCLE), "utf8")).toBe("v2\n");
    expect(readdirSync(folder)).toEqual(["SKILL.md"]);
  });

  it("reports a symlinked folder, a tracked path, a missing checkout or no repository as unavailable", () => {
    const { io, repo, root, scratch } = fixture();
    mkdirSync(join(root, SKILLS), { recursive: true });
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(root, SKILLS, "coordination-session"));
    expect(syncJoinedSkills(io, root)).toMatchObject({ status: "unavailable" });

    const tracked = fixture();
    put(join(tracked.root, SKILLS, "coordination-session", "SKILL.md"), "committed\n");
    git(tracked.repo, "add", ".");
    expect(syncJoinedSkills(tracked.io, tracked.root)).toEqual({
      reason: ".agents/skills/coordination-session/ is tracked or a .gitignore rule keeps it",
      status: "unavailable",
    });
    expect(lstatSync(join(tracked.root, CLAUDE_SKILLS), { throwIfNoEntry: false })).toBeUndefined();

    expect(syncJoinedSkills(io, join(scratch, "missing"))).toMatchObject({
      status: "unavailable",
    });
    expect(existsSync(join(scratch, "missing"))).toBe(false);
    rmSync(join(repo, ".git"), { recursive: true });
    expect(syncJoinedSkills(io, root)).toMatchObject({ status: "unavailable" });
  });
});
