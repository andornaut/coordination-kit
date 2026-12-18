// `role join` installs the kit's managed skills in the role's directory. The managed skills are
// kit-owned: each sync overwrites them from the installed kit and removes the folders of retired
// ones, so edit them only in the Coordination Kit repository.
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Io } from "../core/cli/io.ts";
import { writeDurable } from "../core/files/durable.ts";

const SKILL_DIRECTORIES = { claude: ".claude", codex: ".agents" } as const;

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
      readonly harness: string;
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

/**
 * Overwrite every managed skill in `checkout` for `harness` from the installed kit. Null when every
 * file already matched. A failure is reported, never thrown, so the session still starts.
 */
export function syncJoinedSkills(
  io: Io,
  checkout: string,
  harness: keyof typeof SKILL_DIRECTORIES,
): SkillSync | null {
  try {
    const base = join(checkout, SKILL_DIRECTORIES[harness], "skills");
    if (!lstatSync(checkout).isDirectory()) {
      throw new Error(`${checkout} is not a directory`);
    }
    directory(dirname(base));
    directory(base);
    const updated = MANAGED_SKILLS.filter((name) => syncSkill(bundled(io, name), join(base, name)));
    // Only a real directory is removed; anything else at a retired name stays.
    const removed = RETIRED_SKILLS.filter((name) => {
      const folder = join(base, name);
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
        return false;
      }
      rmSync(folder, { recursive: true });
      return true;
    });
    return updated.length === 0 && removed.length === 0
      ? null
      : { harness, removed, status: "synced", updated };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: "unavailable",
    };
  }
}
