// `role join` installs the kit's managed skills in the role's directory: each skill once in
// `.agents/skills/<name>/`, which most harnesses read. Claude Code reads the same folder through the
// project's link `.claude/skills` to `../.agents/skills`, which the sync creates when it is missing.
// The project commits both. The managed skills are kit-owned: each sync overwrites them from the
// installed kit and removes retired ones, so edit them only in the Coordination Kit repository.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Io } from "../core/cli/io.ts";
import { writeDurable } from "../core/files/durable.ts";

const SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
/** The project link Claude Code reads the shared folder through. */
const CLAUDE_LINK = "../.agents/skills";
/**
 * Earlier releases copied skills here. Codex reads `.agents/skills`, so a sync removes the kit's
 * copies and links to the shared skills, then the emptied folders, and writes nothing new.
 */
const CODEX_SKILLS = ".codex/skills";

/** The bundled skills `role join` keeps in sync. */
export const MANAGED_SKILLS = ["coordination-lifecycle", "coordination-session"] as const;

/** Skills earlier releases installed in checkouts; a sync removes their folders. */
export const RETIRED_SKILLS = [
  "agent-cleanup",
  "coordination-handoff",
  "coordination-recovery",
  "coordination-status",
  "coordination-work-review",
] as const;

interface SkillChanges {
  /** Duplicate links and emptied folders removed from `.codex`, and the entries left there. */
  readonly codex: { readonly kept: readonly string[]; readonly removed: readonly string[] };
  /** Whether this sync created the missing `.claude/skills` link. */
  readonly linked: boolean;
  readonly removed: readonly string[];
  readonly updated: readonly string[];
}

/**
 * `synced` when every harness reads the managed skills. `partial` when they are installed but
 * `.claude/skills` is not the project link, so Claude Code lacks them; `reason` says why.
 */
export type SkillSync =
  | (SkillChanges & { readonly status: "synced" })
  | (SkillChanges & { readonly reason: string; readonly status: "partial" })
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

/** Resolve `path`, or null when it does not resolve. */
function resolved(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Create the project link `.claude/skills` when it is missing. `reason` says why Claude Code cannot
 * read the shared folder, and is null when the link resolves to it.
 */
function claudeLink(checkout: string): { linked: boolean; reason: string | null } {
  const path = join(checkout, CLAUDE_SKILLS);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) {
    directory(dirname(path));
    symlinkSync(CLAUDE_LINK, path);
    return { linked: true, reason: null };
  }
  const lacking = "so Claude Code lacks the managed skills";
  if (!entry.isSymbolicLink()) {
    const kind = entry.isDirectory() ? "a folder" : "not a link";
    return {
      linked: false,
      reason:
        `${CLAUDE_SKILLS} is ${kind}, ${lacking}: move its skills into ${SKILLS}, delete it and ` +
        `link ${CLAUDE_SKILLS} to ${CLAUDE_LINK}`,
    };
  }
  if (resolved(path) === resolved(join(checkout, SKILLS))) {
    return { linked: false, reason: null };
  }
  return {
    linked: false,
    reason: `${CLAUDE_SKILLS} links to ${readlinkSync(path)}, not ${CLAUDE_LINK}, ${lacking}`,
  };
}

/** Whether `path` is `base` or inside it. */
function within(base: string, path: string): boolean {
  return path === base || path.startsWith(base + sep);
}

/** Whether the link at `path` points into the checkout's skill folders, by its text or target. */
function duplicate(checkout: string, path: string): boolean {
  const folders = [SKILLS, CLAUDE_SKILLS].map((folder) => join(checkout, folder));
  const target = resolved(path);
  return (
    folders.some((folder) => within(folder, resolve(dirname(path), readlinkSync(path)))) ||
    (target !== null &&
      folders.some((folder) => {
        const real = resolved(folder);
        return real !== null && within(real, target);
      }))
  );
}

/** Remove the directory at `path` if it is empty. */
function removeEmpty(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isDirectory() !== true || readdirSync(path).length > 0) {
    return false;
  }
  rmSync(path, { recursive: true });
  return true;
}

/**
 * Remove links in `.codex/skills` (or the folder itself as a link) that point to the shared skills,
 * then `.codex/skills` and `.codex` once empty. Other entries stay and are reported as kept.
 */
function clearCodex(checkout: string): { kept: string[]; removed: string[] } {
  const folder = join(checkout, CODEX_SKILLS);
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  const removed: string[] = [];
  if (entry?.isSymbolicLink() === true) {
    if (!duplicate(checkout, folder)) {
      return { kept: [CODEX_SKILLS], removed };
    }
    rmSync(folder);
    removed.push(CODEX_SKILLS);
  } else if (entry?.isDirectory() === true) {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      if (lstatSync(path).isSymbolicLink() && duplicate(checkout, path)) {
        rmSync(path);
        removed.push(`${CODEX_SKILLS}/${name}`);
      }
    }
    if (removeEmpty(folder)) {
      removed.push(CODEX_SKILLS);
    }
  }
  if (removeEmpty(dirname(folder))) {
    removed.push(dirname(CODEX_SKILLS));
  }
  const left = lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;
  const kept = left
    ? readdirSync(folder)
        .sort()
        .map((name) => `${CODEX_SKILLS}/${name}`)
    : [];
  return { kept, removed };
}

/**
 * Overwrite every managed skill in `checkout` from the installed kit, remove retired skills and
 * duplicate Codex copies, and create the Claude Code link when it is missing. Null when nothing changed and
 * every harness reads the skills. A failure is reported, never thrown, so the session still starts.
 */
export function syncJoinedSkills(io: Io, checkout: string): SkillSync | null {
  try {
    if (!lstatSync(checkout).isDirectory()) {
      throw new Error(`${checkout} is not a directory`);
    }
    directory(join(checkout, dirname(SKILLS)));
    directory(join(checkout, SKILLS));
    // Only real directories in real folders go: a project's links and its own skills stay.
    const copies = [CODEX_SKILLS, CLAUDE_SKILLS].filter((folder) =>
      lstatSync(join(checkout, folder), { throwIfNoEntry: false })?.isDirectory(),
    );
    const updated = MANAGED_SKILLS.filter((name) =>
      [
        syncSkill(bundled(io, name), join(checkout, SKILLS, name)),
        ...copies.map((folder) => removeFolder(join(checkout, folder, name))),
      ].includes(true),
    );
    const removed = RETIRED_SKILLS.filter((name) =>
      [SKILLS, ...copies]
        .map((folder) => removeFolder(join(checkout, folder, name)))
        .includes(true),
    );
    const codex = clearCodex(checkout);
    const { linked, reason } = claudeLink(checkout);
    const changes = { codex, linked, removed, updated };
    if (reason !== null) {
      return { ...changes, reason, status: "partial" };
    }
    const quiet = [updated, removed, codex.kept, codex.removed].every((list) => list.length === 0);
    return quiet && !linked ? null : { ...changes, status: "synced" };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: "unavailable",
    };
  }
}
