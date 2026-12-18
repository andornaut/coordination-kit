// `start` installs Workspace Kit's managed skills in the workspace root: each skill once in
// `.agents/skills/<name>/`, which most harnesses read. Claude Code reads the same folder through
// the link `.claude/skills` to `../.agents/skills`, which the sync creates when it is missing. This
// is Coordination Kit's layout, so both kits install into one folder. Any other layout is refused
// before anything is written. The managed skills are kit-owned: each sync overwrites them from the
// installed package and removes retired ones.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { errorMessage } from "./coordination-cli.ts";
import { type Problem, problem } from "./problems.ts";

const SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
/** The link Claude Code reads the shared folder through. */
const CLAUDE_LINK = "../.agents/skills";

/** The package's skills folder, beside `src/` in the source and `dist/` in the package. */
export const BUNDLED_SKILLS = join(dirname(fileURLToPath(import.meta.url)), "..", "skills");

/** The bundled skills `start` keeps in sync. */
export const MANAGED_SKILLS = ["workspace-handoff"] as const;

/** Skills earlier releases installed; a sync removes their folders. */
export const RETIRED_SKILLS: readonly string[] = [];

/** What a sync changed: skill names, and whether it created the `.claude/skills` link. */
export interface SkillSync {
  readonly linked: boolean;
  readonly removed: readonly string[];
  readonly updated: readonly string[];
}

/** A sync refusal: `skills-layout-invalid` before writing, or `skills-install-failed`. */
export class SkillSyncError extends Error {
  readonly code: "skills-layout-invalid" | "skills-install-failed";

  constructor(code: SkillSyncError["code"], message: string) {
    super(message);
    this.code = code;
  }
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

/** Replace `path` with `bytes` through a sibling temporary file. */
function replaceFile(path: string, bytes: Buffer): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes, { mode: 0o644 });
  renameSync(temporary, path);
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
      replaceFile(path, bytes);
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

/** How an entry that should be a folder or the Claude Code link differs from it. */
function described(path: string, entry: Stats): string {
  if (entry.isSymbolicLink()) {
    return `links to ${readlinkSync(path)}`;
  }
  return entry.isDirectory() ? "is a folder" : "is not a folder";
}

/**
 * Refuse a layout the sync would not install into: each of `.agents`, `.agents/skills`, the
 * managed skill folders and `.claude` must be a real folder or absent, and `.claude/skills` the
 * link to the shared folder or absent.
 */
function checkLayout(root: string): void {
  const refuse = (path: string, entry: Stats, fix: string): never => {
    throw new SkillSyncError(
      "skills-layout-invalid",
      `${path} ${described(join(root, path), entry)}: ${fix}`,
    );
  };
  for (const path of [
    dirname(SKILLS),
    SKILLS,
    ...MANAGED_SKILLS.map((name) => `${SKILLS}/${name}`),
    dirname(CLAUDE_SKILLS),
  ]) {
    const entry = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (entry !== undefined && !entry.isDirectory()) {
      refuse(path, entry, `make ${path} a folder`);
    }
  }
  const path = join(root, CLAUDE_SKILLS);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) {
    return;
  }
  const shared = join(root, SKILLS);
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
 * Check the skill layout of `root`, then overwrite every managed skill from `bundled`, remove
 * retired skills and create the Claude Code link when it is missing. Throws SkillSyncError.
 */
export function syncManagedSkills(bundled: string, root: string): SkillSync {
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new SkillSyncError("skills-install-failed", `${root} is not a directory`);
  }
  checkLayout(root);
  try {
    directory(join(root, dirname(SKILLS)));
    directory(join(root, SKILLS));
    const updated = MANAGED_SKILLS.filter((name) =>
      syncSkill(join(bundled, name), join(root, SKILLS, name)),
    );
    const removed = RETIRED_SKILLS.filter((name) => {
      const folder = join(root, SKILLS, name);
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
        return false;
      }
      rmSync(folder, { recursive: true });
      return true;
    });
    const link = join(root, CLAUDE_SKILLS);
    const linked = lstatSync(link, { throwIfNoEntry: false }) === undefined;
    if (linked) {
      directory(dirname(link));
      symlinkSync(CLAUDE_LINK, link);
    }
    return { linked, removed, updated };
  } catch (error) {
    throw new SkillSyncError("skills-install-failed", errorMessage(error));
  }
}

/** The sync `start` runs: what it changed, or the problem that stopped it. */
export function startSkillSync(
  bundled: string,
  root: string,
): { skillSync: SkillSync; problem?: never } | { skillSync: null; problem: Problem } {
  try {
    return { skillSync: syncManagedSkills(bundled, root) };
  } catch (error) {
    if (error instanceof SkillSyncError) {
      return { skillSync: null, problem: problem(error.code, error.message) };
    }
    throw error;
  }
}
