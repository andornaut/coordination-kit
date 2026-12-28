// What every form of `init` does at a checkout: file checks, the init lock, and role
// instructions.
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { namedRole, roleInstructionsPath } from "../../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  STATE_DIR_NAME,
  type WorkspaceConfig,
} from "../../core/configuration/layout.ts";
import { isTempOf, removeStaleTemps, writeDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { type GitRunner, isIgnored, outsideRepository } from "../../core/git.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import { systemClock } from "../args.ts";

/**
 * The top of a primary checkout at `path`, never a linked worktree or a folder below; else
 * `reason`.
 */
export function primaryCheckout(git: GitRunner, path: string, reason: string): string {
  const canonical = realpathSync(path);
  const [top, gitDir, common] = git(canonical, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ])
    .trimEnd()
    .split("\n");
  if (realpathSync(top!) !== canonical || realpathSync(gitDir!) !== realpathSync(common!)) {
    throw new ReasonedStoreError("checkout-not-primary", reason);
  }
  return canonical;
}

/** The checkout that the argument PATH names. */
export function projectCheckout(git: GitRunner, path: string): string {
  const reason =
    "PATH is not the top of a primary Git checkout: use the top of the primary checkout";
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new ReasonedStoreError("checkout-not-primary", reason);
  }
  try {
    return primaryCheckout(git, path, reason);
  } catch (error) {
    throw outsideRepository(error) ? new ReasonedStoreError("checkout-not-primary", reason) : error;
  }
}

const STATE_DIR_MODE = 0o700;

/** The configuration read before the lock no longer matches the one read under it. */
export const CONFIG_CHANGED = `${CONFIG_FILE_NAME} changed during init: run init again`;

/** Mutating commands do not follow an existing symlink when inspecting their own file paths. */
export function regularFile(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) {
      throw new ReasonedStoreError(
        "path-conflict",
        "the managed file is not a regular file: replace it with a regular file",
      );
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * Create `path` unless it exists: a tracked folder with the default mode, the state folder private.
 */
export function ensureDirectory(path: string, mode?: number): void {
  try {
    mkdirSync(path, mode === undefined ? {} : { mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  if (!lstatSync(path).isDirectory()) {
    throw new ReasonedStoreError(
      "path-conflict",
      "the managed directory is not a directory: replace it with a directory",
    );
  }
}

/**
 * Refuse a state folder that Git does not ignore, which the store refuses, and with `installs` such
 * a node_modules too. `init` never edits `.gitignore`: this comes before the first write, and names
 * every missing line at once.
 */
export function assertIgnored(git: GitRunner, root: string, installs: boolean): void {
  const state = lstatSync(join(root, STATE_DIR_NAME), { throwIfNoEntry: false });
  if (state !== undefined && !state.isDirectory()) {
    throw new ReasonedStoreError(
      "path-conflict",
      `${STATE_DIR_NAME} is not a directory: replace it with a directory`,
    );
  }
  const lines = [STATE_DIR_NAME, ...(installs ? ["node_modules"] : [])]
    .filter((name) => !isIgnored(git, root, `${name}/`))
    .map((name) => `/${name}/`);
  if (lines.length > 0) {
    throw new ReasonedStoreError("state-not-ignored", `add ${lines.join(" and ")} to .gitignore`);
  }
}

/** The work folder of the project at `path`, and its Git keep file, which only an empty folder needs. */
export function workFolder(path: string) {
  const folder = join(path, "docs", "work");
  const keep = join(folder, ".gitkeep");
  const parent = lstatSync(dirname(folder), { throwIfNoEntry: false });
  if (parent !== undefined && !parent.isDirectory()) {
    throw new ReasonedStoreError(
      "path-conflict",
      "the managed directory is not a directory: replace it with a directory",
    );
  }
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (found !== undefined && !found.isDirectory()) {
    throw new ReasonedStoreError(
      "path-conflict",
      "the managed directory is not a directory: replace it with a directory",
    );
  }
  const kept = regularFile(keep);
  const empty = found === undefined || readdirSync(folder).every((name) => isTempOf(keep, name));
  return { folder, keep, keepMissing: !kept && empty, missing: found === undefined };
}

export function ensureWorkFolder({
  folder,
  keep,
  keepMissing,
}: ReturnType<typeof workFolder>): void {
  ensureDirectory(dirname(folder));
  ensureDirectory(folder);
  removeStaleTemps(systemClock().getTime(), keep);
  if (keepMissing) {
    writeDurable(keep, "", { exclusive: true, mode: 0o644 });
  }
}

/** Refuse a registry whose configuration is gone. */
export function assertNoRegistry(varDir: string): void {
  if (regularFile(join(varDir, "registry.json"))) {
    throw new StoreError("registry-without-config");
  }
}

/** The file in the state folder that every `init` leaves. */
export const INIT_LOCK = "init.lock";

/** Run `action` under the init lock of the private state directory, created when missing. */
export function withInitLock<T>(repo: string, action: (varDir: string) => T): T {
  const varDir = join(repo, STATE_DIR_NAME);
  ensureDirectory(varDir, STATE_DIR_MODE);
  const lock = join(varDir, INIT_LOCK);
  regularFile(lock);
  return withLock(lock, () => action(varDir), { timeoutSeconds: 30 });
}

/**
 * The placeholder role instructions `init` writes for a role without them.
 */
function placeholderInstructions(address: string): string {
  return [
    `# ${address}`,
    "",
    "This role's instructions: its responsibilities, boundaries and how it works with the other " +
      "roles.",
    "",
  ].join("\n");
}

/**
 * Each of `roles` that is declared, with its instructions under the configured instructions root,
 * created when missing and otherwise kept as they are. A single-role project needs none.
 */
export function roleInstructionsPlan(
  repo: string,
  config: WorkspaceConfig,
  roles: readonly string[],
) {
  return roles.filter(namedRole).flatMap((address) => {
    const path = roleInstructionsPath(repo, config, address);
    return path === null
      ? []
      : [{ action: regularFile(path) ? "preserve" : "create", address, path }];
  });
}

export function writeRoleInstructions(plan: ReturnType<typeof roleInstructionsPlan>): void {
  for (const { action, address, path } of plan) {
    removeStaleTemps(systemClock().getTime(), path);
    if (action === "create") {
      mkdirSync(dirname(path), { mode: 0o755, recursive: true });
      ensureDirectory(dirname(path));
      writeDurable(path, placeholderInstructions(address), { exclusive: true, mode: 0o644 });
    }
  }
}
