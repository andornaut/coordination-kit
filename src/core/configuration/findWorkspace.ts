// The workspaces on this machine. Each command that succeeds in a workspace records its folder, one file
// each, in the user's state directory, so an address finds its workspace from any folder. Nothing
// else follows from being recorded: it grants no trust. A project ID is unique among them, so that an
// address names one role on the machine.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { holdLock, LockBusy, type LockHandle } from "../files/lock.ts";
import { homeFolder } from "../home.ts";
import { sha256Hex } from "../ids.ts";
import { isRecord } from "../validate.ts";
import { CONFIG_FILE_NAME, STATE_DIR_NAME } from "./layout.ts";
import { foreignPart } from "./owner.ts";

/** A project that several workspaces have, so that its name alone does not say which is meant. */
export class ProjectAmbiguous extends Error {
  readonly project: string;
  readonly roots: readonly string[];

  constructor(project: string, roots: readonly string[]) {
    super(`several workspaces have a project ${project}: ${roots.join(", ")}`);
    this.name = "ProjectAmbiguous";
    this.project = project;
    this.roots = roots;
  }
}

/** The kit's folder in the user's state directory. */
export const userStateDirectory = (): string =>
  join(process.env.XDG_STATE_HOME || join(homeFolder(), ".local", "state"), "coordination-kit");

const recordsDirectory = (): string => join(userStateDirectory(), "workspaces");

const recordFile = (root: string): string => join(recordsDirectory(), sha256Hex(root).slice(0, 16));

/**
 * Whether the checkout at `root` is a linked worktree, which has the configuration of its primary
 * checkout and is no workspace. The Git directory of one names the common one in `commondir`.
 */
function isLinkedWorktree(root: string): boolean {
  try {
    const [, directory] = /^gitdir: (.+)$/mu.exec(readFileSync(join(root, ".git"), "utf8")) ?? [];
    return directory !== undefined && existsSync(join(resolve(root, directory), "commondir"));
  } catch {
    // A folder, as in a primary checkout, or nothing.
    return false;
  }
}

/**
 * Whether the configuration at `root` is a copy that makes no workspace: that of a linked worktree, or
 * the one that a move of every project left in the state directory, which keeps the history readable.
 */
const isCopy = (root: string): boolean =>
  basename(dirname(root)) === STATE_DIR_NAME || isLinkedWorktree(root);

/** Record the workspace at `folder`. A state directory that cannot be written is no error. */
export function rememberWorkspace(folder: string): void {
  try {
    if (!existsSync(join(folder, CONFIG_FILE_NAME)) || isCopy(folder)) {
      return;
    }
    const root = realpathSync(folder);
    const path = recordFile(root);
    if (!existsSync(path)) {
      mkdirSync(recordsDirectory(), { mode: 0o700, recursive: true });
      writeFileSync(path, `${root}\n`, { mode: 0o600 });
    }
  } catch {
    // As in a sandbox. The next command tries again.
  }
}

/** Whether the user has used a workspace at `root`, a real path. */
export const isRecorded = (root: string): boolean => existsSync(recordFile(root));

/**
 * The IDs of the projects of the workspace at `root`: none without a configuration there, and null
 * when it cannot be read.
 */
function projectsAt(root: string): readonly string[] | null {
  try {
    const config: unknown = JSON.parse(readFileSync(join(root, CONFIG_FILE_NAME), "utf8"));
    return isRecord(config) && isRecord(config.projects) ? Object.keys(config.projects) : null;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? [] : null;
  }
}

/** The real path of `root`, or `root` itself without one. */
function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/**
 * Whether the workspace at `root` is known to be another user's. One that cannot be looked at stays a
 * workspace that cannot be read, which no command takes for one without what it looks for.
 */
function isForeign(root: string): boolean {
  try {
    return foreignPart(root) !== null;
  } catch {
    return false;
  }
}

/**
 * The folders that the records name, and the paths of the records that cannot be used: those that cannot
 * be read, and those of a workspace that is another user's now, in which nothing is read.
 */
function readRecords(): { readonly folders: string[]; readonly unreadable: string[] } {
  const directory = recordsDirectory();
  const folders: string[] = [];
  const unreadable: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(directory).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      unreadable.push(directory);
    }
  }
  for (const name of names) {
    const path = join(directory, name);
    try {
      const folder = readFileSync(path, "utf8").trimEnd();
      if (isForeign(folder)) {
        unreadable.push(path);
      } else {
        folders.push(folder);
      }
    } catch {
      unreadable.push(path);
    }
  }
  return { folders, unreadable };
}

/**
 * The entries of the records that cannot be used. A command goes on without them; `check` names
 * them.
 */
export const unreadableRecords = (): readonly string[] => readRecords().unreadable;

/** The recorded workspaces that still have a configuration with projects, or an unreadable one. */
export function workspaceRoots(): string[] {
  const roots = readRecords()
    .folders.filter((root) => isAbsolute(root) && projectsAt(root)?.length !== 0 && !isCopy(root))
    .map(realRoot);
  return [...new Set(roots)].sort();
}

/** The recorded workspaces whose projects are unknown, because their file cannot be read. */
export const unreadableWorkspaces = (): string[] =>
  workspaceRoots().filter((root) => projectsAt(root) === null);

/** The recorded workspaces other than those at `own` that have `project`. */
export function otherWorkspacesWith(project: string, ...own: readonly string[]): string[] {
  const except = new Set(own.map(realRoot));
  return workspaceRoots().filter((root) => !except.has(root) && hasProject(root, project));
}

/**
 * The root of the one workspace that has `project`, or null. The one at `own` counts without a
 * record.
 */
export function workspaceWith(project: string, own?: string): string | null {
  const roots =
    own !== undefined && hasProject(own, project)
      ? [realRoot(own), ...otherWorkspacesWith(project, own)].sort()
      : otherWorkspacesWith(project);
  if (roots.length > 1) {
    throw new ProjectAmbiguous(project, roots);
  }
  return roots[0] ?? null;
}

/** Whether the workspace at `root` has `project`. */
export const hasProject = (root: string, project: string): boolean =>
  projectsAt(root)?.includes(project) === true;

/** Whether the workspace at `root` has a configuration that cannot be read. */
export const isUnreadable = (root: string): boolean => projectsAt(root) === null;

/**
 * Run `change`, which checks and writes project IDs, while no other command of the user does. Take
 * every other lock first. A state directory that cannot be written is no error: then nothing
 * excludes the other commands.
 */
export function withProjectNames<T>(change: () => T): T {
  let lock: LockHandle | undefined;
  try {
    mkdirSync(userStateDirectory(), { mode: 0o700, recursive: true });
    lock = holdLock(join(userStateDirectory(), "projects.lock"), { timeoutSeconds: 30 });
  } catch (error) {
    if (error instanceof LockBusy) {
      throw error;
    }
  }
  try {
    return change();
  } finally {
    lock?.release();
  }
}
