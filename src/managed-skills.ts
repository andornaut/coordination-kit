// `start` copies Workspace Kit's managed skills into the workspace root's `.agents/skills/`.
// Coordination Kit's `role join` at the root creates the `.claude/skills` link to that folder and
// checks the layout. The managed skills are kit-owned: each sync overwrites them from the
// installed package and removes retired ones.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { errorMessage } from "./coordination-cli.ts";
import { type Problem, problem } from "./problems.ts";

const SKILLS = ".agents/skills";

/** The package's skills folder, beside `src/` in the source and `dist/` in the package. */
export const BUNDLED_SKILLS = join(dirname(fileURLToPath(import.meta.url)), "..", "skills");

/** The bundled skills `start` keeps in sync. */
export const MANAGED_SKILLS = ["workspace-handoff"] as const;

/** Skills earlier releases installed; a sync removes their folders. */
export const RETIRED_SKILLS: readonly string[] = [];

/** The skill names a sync changed. */
export interface SkillSync {
  readonly removed: readonly string[];
  readonly updated: readonly string[];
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
  mkdirSync(target, { recursive: true });
  const files = readdirSync(source);
  let changed = false;
  for (const name of files) {
    const bytes = readFileSync(join(source, name));
    const path = join(target, name);
    if (!current(path)?.equals(bytes)) {
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, bytes, { mode: 0o644 });
      renameSync(temporary, path);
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

/**
 * Overwrite every managed skill in `root` from `bundled` and remove retired skills, creating
 * `.agents/skills` when it is missing.
 */
export function syncManagedSkills(bundled: string, root: string): SkillSync {
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`${root} is not a directory`);
  }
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
  return { removed, updated };
}

/** The sync `start` runs: what it changed, or the `skills-install-failed` problem. */
export function startSkillSync(
  bundled: string,
  root: string,
): { skillSync: SkillSync; problem?: never } | { skillSync: null; problem: Problem } {
  try {
    return { skillSync: syncManagedSkills(bundled, root) };
  } catch (error) {
    return { skillSync: null, problem: problem("skills-install-failed", errorMessage(error)) };
  }
}
