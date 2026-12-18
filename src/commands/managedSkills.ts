// `role join` installs the kit's managed skills in the role's directory: each skill once in
// `.agents/skills/<name>/`, which most harnesses read. Claude Code reads the same folder through the
// project's link `.claude/skills` to `../.agents/skills`, which the sync creates when it is missing.
// The project commits both. Any other layout is refused before anything is written; the
// Coordination Kit 21 migration converts earlier layouts. The managed skills are kit-owned: each
// sync overwrites them from the installed kit and removes retired ones, so edit them only in the
// Coordination Kit repository.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  symlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Io } from "../core/cli/io.ts";
import { writeDurable } from "../core/files/durable.ts";
import { ReasonedStoreError } from "../store/types.ts";

const SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
/** The project link Claude Code reads the shared folder through. */
const CLAUDE_LINK = "../.agents/skills";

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

/** What a sync changed: skill names, and whether it created the `.claude/skills` link. */
export interface SkillSync {
  readonly linked: boolean;
  readonly removed: readonly string[];
  readonly updated: readonly string[];
}

function bundled(io: Io, name: string): string {
  return io.entry === undefined
    ? fileURLToPath(new URL(`../../skills/${name}`, import.meta.url))
    : join(dirname(io.entry), "..", "skills", name);
}

/** Create the directory `path` in an existing parent if absent. */
function directory(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(path);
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

/** Resolve `path`, or null when it does not resolve. */
function resolved(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** How an entry that should be a folder or the project link differs from it. */
function described(path: string, entry: Stats): string {
  if (entry.isSymbolicLink()) {
    return `links to ${readlinkSync(path)}`;
  }
  return entry.isDirectory() ? "is a folder" : "is not a folder";
}

/**
 * Refuse a layout `role join` would not install into: each of `.agents`, `.agents/skills`, its
 * managed skill folders and `.claude` must be a real folder or absent, and `.claude/skills` the
 * link to the shared folder or absent.
 */
function checkLayout(checkout: string): void {
  const refuse = (path: string, entry: Stats, fix: string): never => {
    throw new ReasonedStoreError(
      "skills-layout-invalid",
      `${path} ${described(join(checkout, path), entry)}: run the Coordination Kit 21 migration ` +
        `or ${fix}`,
    );
  };
  for (const path of [
    dirname(SKILLS),
    SKILLS,
    ...MANAGED_SKILLS.map((name) => `${SKILLS}/${name}`),
    dirname(CLAUDE_SKILLS),
  ]) {
    const entry = lstatSync(join(checkout, path), { throwIfNoEntry: false });
    if (entry !== undefined && !entry.isDirectory()) {
      refuse(path, entry, `make ${path} a folder`);
    }
  }
  const path = join(checkout, CLAUDE_SKILLS);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) {
    return;
  }
  const shared = join(checkout, SKILLS);
  const target = entry.isSymbolicLink() ? resolved(path) : undefined;
  if (
    !entry.isSymbolicLink() ||
    (resolve(dirname(path), readlinkSync(path)) !== shared &&
      (target === null || target !== resolved(shared)))
  ) {
    refuse(CLAUDE_SKILLS, entry, `replace ${CLAUDE_SKILLS} with a link to ${CLAUDE_LINK}`);
  }
}

/**
 * Check the skill layout of `checkout`, then overwrite every managed skill from the installed kit,
 * remove retired skills and create the Claude Code link when it is missing. Null when nothing
 * changed. Refuses with `skills-layout-invalid` before writing anything, and with
 * `skills-install-failed` when the install itself fails.
 */
export function syncJoinedSkills(io: Io, checkout: string): SkillSync | null {
  if (lstatSync(checkout, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new ReasonedStoreError("skills-install-failed", `${checkout} is not a directory`);
  }
  checkLayout(checkout);
  try {
    directory(join(checkout, dirname(SKILLS)));
    directory(join(checkout, SKILLS));
    const updated = MANAGED_SKILLS.filter((name) =>
      syncSkill(bundled(io, name), join(checkout, SKILLS, name)),
    );
    const removed = RETIRED_SKILLS.filter((name) => {
      const folder = join(checkout, SKILLS, name);
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
        return false;
      }
      rmSync(folder, { recursive: true });
      return true;
    });
    const link = join(checkout, CLAUDE_SKILLS);
    const linked = lstatSync(link, { throwIfNoEntry: false }) === undefined;
    if (linked) {
      directory(dirname(link));
      symlinkSync(CLAUDE_LINK, link);
    }
    return updated.length === 0 && removed.length === 0 && !linked
      ? null
      : { linked, removed, updated };
  } catch (error) {
    throw new ReasonedStoreError(
      "skills-install-failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}
