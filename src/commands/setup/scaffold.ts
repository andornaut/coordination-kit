// What every form of `init` does at a checkout: file checks, the init lock, role instructions and
// the managed section of AGENTS.md.
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { namedRole, roleInstructionsPath } from "../../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  STATE_DIR_NAME,
  type WorkspaceConfig,
} from "../../core/configuration/layout.ts";
import { linkedWorkspace, linkFile, writeLink } from "../../core/configuration/workspaceLink.ts";
import { writeDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { type GitRunner, isIgnored, outsideRepository } from "../../core/git.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import {
  INSTRUCTIONS,
  managedSection,
  newlineOf,
  type SectionScope,
  withSection,
} from "./instructions.ts";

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
  const reason = `${path} is not the top of a primary Git checkout`;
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
      throw new ReasonedStoreError("path-conflict", `${basename(path)} is not a regular file`);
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
    throw new ReasonedStoreError("path-conflict", `${basename(path)} is not a directory`);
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
    throw new ReasonedStoreError("path-conflict", `${STATE_DIR_NAME} is not a directory`);
  }
  const lines = [STATE_DIR_NAME, ...(installs ? ["node_modules"] : [])]
    .filter((name) => !isIgnored(git, root, `${name}/`))
    .map((name) => `/${name}/`);
  if (lines.length > 0) {
    throw new ReasonedStoreError("state-not-ignored", `add ${lines.join(" and ")} to .gitignore`);
  }
}

/** The work folder of the project at `path`, and the empty file that keeps a new one in Git. */
export function workFolder(path: string) {
  const folder = join(path, "docs", "work");
  return {
    folder,
    keep: join(folder, ".gitkeep"),
    missing: lstatSync(folder, { throwIfNoEntry: false }) === undefined,
  };
}

export function ensureWorkFolder({ folder, keep, missing }: ReturnType<typeof workFolder>): void {
  ensureDirectory(dirname(folder));
  ensureDirectory(folder);
  if (missing) {
    writeDurable(keep, "", { mode: 0o644 });
  }
}

/** Refuse a registry whose configuration is gone. */
export function assertNoRegistry(varDir: string): void {
  if (regularFile(join(varDir, "registry.json"))) {
    throw new StoreError("registry-without-config");
  }
}

/** Run `action` under the init lock of the private state directory, created when missing. */
export function withInitLock<T>(repo: string, action: (varDir: string) => T): T {
  const varDir = join(repo, STATE_DIR_NAME);
  ensureDirectory(varDir, STATE_DIR_MODE);
  const lock = join(varDir, "init.lock");
  regularFile(lock);
  return withLock(lock, () => action(varDir), { timeoutSeconds: 30 });
}

/**
 * The placeholder role instructions `init` writes for a role without them; Coordination Kit never
 * reads them.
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
    if (action === "create") {
      mkdirSync(dirname(path), { mode: 0o755, recursive: true });
      ensureDirectory(dirname(path));
      writeDurable(path, placeholderInstructions(address), { exclusive: true, mode: 0o644 });
    }
  }
}

/** The folder of a project checkout's worker worktrees, one per work item. */
const WORKTREES = ".worktrees/";

/**
 * The managed section of the AGENTS.md in `folder`: unless Git tracks the file, its section is
 * created or updated. `excluded` are the lines for the repository's exclude file `localExclude`:
 * that file and the folder of the worker worktrees, unless Git already ignores them. A checkout
 * other than the root also gets its link to the workspace, in a state folder that Git is to ignore.
 */
export function instructionsPlan(
  git: GitRunner,
  entry: string | undefined,
  folder: string,
  scope: SectionScope,
) {
  const path = join(folder, INSTRUCTIONS);
  const tracked = git(folder, ["ls-files", "--", INSTRUCTIONS]) !== "";
  const existing = !tracked && regularFile(path) ? readFileSync(path, "utf8") : undefined;
  const content = managedSection(entry, scope, newlineOf(existing));
  const updated = withSection(existing, content);
  const { root } = scope;
  const linked = folder === root ? null : linkedWorkspace(folder);
  const link =
    folder === root
      ? null
      : {
          action: linked === null ? "create" : linked === root ? "preserve" : "update",
          path: linkFile(folder),
          root,
        };
  const excluded = [
    ...(tracked || isIgnored(git, folder, INSTRUCTIONS) ? [] : [`/${INSTRUCTIONS}`]),
    ...(isIgnored(git, folder, WORKTREES) ? [] : [`/${WORKTREES}`]),
  ];
  if (link !== null && !isIgnored(git, folder, `${STATE_DIR_NAME}/`)) {
    excluded.push(`/${STATE_DIR_NAME}/`);
  }
  const localExclude =
    excluded.length === 0
      ? null
      : git(folder, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ]).trimEnd();
  return {
    excluded,
    existing,
    folder,
    instructions: {
      action: tracked
        ? "preserve-tracked"
        : existing === undefined
          ? "create"
          : existing === updated
            ? "preserve"
            : "update",
      content,
      path,
    },
    link,
    localExclude,
    tracked,
    updated,
  };
}

/** Write what `instructionsPlan` planned, refusing a file Git still does not ignore. */
export function applyInstructions(git: GitRunner, plan: ReturnType<typeof instructionsPlan>): void {
  const { excluded, existing, folder, link, localExclude, tracked, updated } = plan;
  if (localExclude !== null) {
    ensureDirectory(dirname(localExclude));
    const previous = regularFile(localExclude) ? readFileSync(localExclude, "utf8") : "";
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    const lines = excluded.map((pattern) => `${pattern}${line}`).join("");
    appendFileSync(localExclude, `${prefix}${lines}`, { mode: 0o644 });
  }
  if (link !== null && link.action !== "preserve") {
    writeLink(folder, link.root);
  }
  if (tracked) {
    return;
  }
  if (!isIgnored(git, folder, INSTRUCTIONS)) {
    throw new StoreError("instructions-not-ignored");
  }
  const { path } = plan.instructions;
  if (updated !== existing) {
    writeDurable(
      path,
      updated,
      existing === undefined
        ? { exclusive: true, mode: 0o644 }
        : {
            mode: lstatSync(path).mode & 0o777,
            onStage(stage) {
              if (
                stage === "synced" &&
                (!regularFile(path) || readFileSync(path, "utf8") !== existing)
              ) {
                throw new Error(`${INSTRUCTIONS} changed during setup`);
              }
            },
          },
    );
  }
}
