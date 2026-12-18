// `role join` installs the kit's managed skills in the role's directory: each skill once in
// `.agents/skills/<name>/`, which most harnesses read, with a relative link `.claude/skills/<name>`
// for Claude Code. Both paths go in the repository's `info/exclude`, so they stay untracked without
// a `.gitignore` change. The managed skills are kit-owned: each sync overwrites them from the
// installed kit and removes retired ones, so edit them only in the Coordination Kit repository.
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Io } from "../core/cli/io.ts";
import { writeDurable } from "../core/files/durable.ts";
import { type GitRunner, isIgnored, systemGit } from "../core/git.ts";

const SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
/** Earlier releases copied skills here; a sync removes those copies and writes nothing new. */
const CODEX_SKILLS = ".codex/skills";

/** The bundled skills `role join` keeps in sync. */
export const MANAGED_SKILLS = ["coordination-lifecycle", "coordination-session"] as const;

/** Skills earlier releases installed in checkouts; a sync removes their folders. */
export const RETIRED_SKILLS = [
  "agent-cleanup",
  "coordination-status",
  "coordination-work-review",
] as const;

export type SkillSync =
  | {
      /** Patterns appended to the repository's `info/exclude`. */
      readonly excluded: readonly string[];
      readonly removed: readonly string[];
      readonly status: "synced";
      readonly updated: readonly string[];
    }
  | { readonly reason: string; readonly status: "unavailable" };

function bundled(io: Io, name: string): string {
  return io.entry === undefined
    ? fileURLToPath(new URL(`../../skills/${name}`, import.meta.url))
    : join(dirname(io.entry), "..", "skills", name);
}

/** Create `path` in an existing parent if absent; an entry must be a directory, not a symlink. */
function directory(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(path);
  }
  if (!lstatSync(path).isDirectory()) {
    throw new Error(`${path} is not a directory`);
  }
}

/** The bytes at `path`, or null if absent; an existing entry must be a regular file. */
function current(path: string): Buffer | null {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) {
    return null;
  }
  if (!entry.isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
  return readFileSync(path);
}

/** Overwrite one skill's folder with the bundled files and report whether anything changed. */
function syncSkill(source: string, target: string): boolean {
  directory(target);
  const files = readdirSync(source);
  let changed = false;
  for (const name of files) {
    const bytes = readFileSync(join(source, name));
    const path = join(target, name);
    if (!current(path)?.equals(bytes)) {
      writeDurable(path, bytes, { mode: 0o644 });
      changed = true;
    }
  }
  for (const name of readdirSync(target)) {
    if (!files.includes(name)) {
      current(join(target, name));
      rmSync(join(target, name));
      changed = true;
    }
  }
  return changed;
}

/** Remove the real directory at `path`; anything else stays. Report whether it was removed. */
function removeFolder(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return false;
  }
  rmSync(path, { recursive: true });
  return true;
}

/** Point `path` at `target` with a relative link, replacing an earlier copy or another link. */
function link(path: string, target: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink() === true && readlinkSync(path) === target) {
    return false;
  }
  if (entry !== undefined && !entry.isSymbolicLink() && !entry.isDirectory()) {
    throw new Error(`${path} is not a directory or link`);
  }
  if (entry?.isDirectory() === true) {
    rmSync(path, { recursive: true });
  }
  // A new link renamed over the old one replaces it atomically.
  const temporary = `${path}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  symlinkSync(target, temporary);
  renameSync(temporary, path);
  return true;
}

/** Escape the characters a gitignore pattern treats as special. */
function pattern(path: string): string {
  if (/[\r\n]/.test(path)) {
    throw new Error("a path with a line break cannot be excluded");
  }
  return path.replace(/[\\*?[]/g, "\\$&");
}

/**
 * Add each managed skill's folder and link to the repository's `info/exclude` (in the common Git
 * directory, shared by linked worktrees) unless Git already ignores it, then require that both are
 * ignored and untracked. Returns the patterns appended.
 */
function exclude(git: GitRunner, checkout: string): string[] {
  const prefix = git(checkout, ["rev-parse", "--show-prefix"]).trimEnd();
  const paths = MANAGED_SKILLS.flatMap((name) => [
    `${SKILLS}/${name}/`,
    `${CLAUDE_SKILLS}/${name}`,
  ]);
  const missing = paths.filter((path) => !isIgnored(git, checkout, path));
  const entries = missing.map((path) => `/${pattern(prefix + path)}`);
  if (entries.length > 0) {
    const file = git(checkout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/exclude",
    ]).trimEnd();
    directory(dirname(file));
    const previous = current(file)?.toString("utf8") ?? "";
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const lead = previous === "" || previous.endsWith("\n") ? "" : line;
    appendFileSync(file, lead + entries.map((entry) => entry + line).join(""), { mode: 0o644 });
  }
  const kept = paths.find(
    (path) =>
      !isIgnored(git, checkout, path) ||
      git(checkout, ["--literal-pathspecs", "ls-files", "--", path]) !== "",
  );
  if (kept !== undefined) {
    throw new Error(`${kept} is tracked or a .gitignore rule keeps it`);
  }
  return entries;
}

/**
 * Overwrite every managed skill in `checkout` from the installed kit, link it for Claude Code,
 * keep both untracked and remove retired skills. Null when nothing changed. A failure is reported,
 * never thrown, so the session still starts.
 */
export function syncJoinedSkills(
  io: Io,
  checkout: string,
  git: GitRunner = systemGit(io.env),
): SkillSync | null {
  try {
    if (!lstatSync(checkout).isDirectory()) {
      throw new Error(`${checkout} is not a directory`);
    }
    const excluded = exclude(git, checkout);
    for (const folder of [SKILLS, CLAUDE_SKILLS]) {
      directory(join(checkout, dirname(folder)));
      directory(join(checkout, folder));
    }
    const updated = MANAGED_SKILLS.filter((name) => {
      const files = syncSkill(bundled(io, name), join(checkout, SKILLS, name));
      const linked = link(join(checkout, CLAUDE_SKILLS, name), `../../${SKILLS}/${name}`);
      const copy = removeFolder(join(checkout, CODEX_SKILLS, name));
      return files || linked || copy;
    });
    const removed = RETIRED_SKILLS.filter((name) =>
      [SKILLS, CLAUDE_SKILLS, CODEX_SKILLS]
        .map((folder) => removeFolder(join(checkout, folder, name)))
        .includes(true),
    );
    return updated.length === 0 && removed.length === 0 && excluded.length === 0
      ? null
      : { excluded, removed, status: "synced", updated };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: "unavailable",
    };
  }
}
