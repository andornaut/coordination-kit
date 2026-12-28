// The workspaces on this machine. Each command that runs in a workspace records its folder, one file
// each, in the user's state directory, so an address finds its workspace from any folder. Nothing
// else follows from being recorded: it grants no trust.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { sha256Hex } from "../ids.ts";
import { isRecord } from "../validate.ts";
import { CONFIG_FILE_NAME } from "./layout.ts";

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
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "coordination-kit");

const recordsDirectory = (): string => join(userStateDirectory(), "workspaces");

/** Record the workspace at `root`, a real path. A state directory that cannot be written is no error. */
export function rememberWorkspace(root: string): void {
  const directory = recordsDirectory();
  const path = join(directory, sha256Hex(root).slice(0, 16));
  try {
    if (!existsSync(path) && existsSync(join(root, CONFIG_FILE_NAME))) {
      mkdirSync(directory, { mode: 0o700, recursive: true });
      writeFileSync(path, `${root}\n`, { mode: 0o600 });
    }
  } catch {
    // As in a sandbox. The next command tries again.
  }
}

/** The IDs of the projects of the workspace at `root`, none when its file cannot be read. */
function projectsAt(root: string): readonly string[] {
  try {
    const config: unknown = JSON.parse(readFileSync(join(root, CONFIG_FILE_NAME), "utf8"));
    return isRecord(config) && isRecord(config.projects) ? Object.keys(config.projects) : [];
  } catch {
    return [];
  }
}

/** The recorded workspaces that still have projects, in order. */
export function workspaceRoots(): string[] {
  const directory = recordsDirectory();
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory)
    .map((name) => readFileSync(join(directory, name), "utf8").trimEnd())
    .filter((root) => isAbsolute(root) && projectsAt(root).length > 0)
    .sort();
}

/** The root of the one workspace that has `project`, or null. */
export function workspaceWith(project: string): string | null {
  const roots = workspaceRoots().filter((root) => projectsAt(root).includes(project));
  if (roots.length > 1) {
    throw new ProjectAmbiguous(project, roots);
  }
  return roots[0] ?? null;
}

/** Whether the workspace at `root` has `project`. */
export const hasProject = (root: string, project: string): boolean =>
  projectsAt(root).includes(project);
