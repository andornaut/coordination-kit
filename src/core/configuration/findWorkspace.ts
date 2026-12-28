// The workspaces on this machine: the folders directly below the user's trusted parents that hold a
// coordination-kit.json. An address without a root is looked up in them.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { isRecord } from "../validate.ts";
import { CONFIG_FILE_NAME } from "./layout.ts";
import { readUserConfig } from "./userConfig.ts";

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

/** The IDs of the projects of the workspace at `root`, none when its file cannot be read. */
function projectsAt(root: string): readonly string[] {
  try {
    const config: unknown = JSON.parse(readFileSync(join(root, CONFIG_FILE_NAME), "utf8"));
    return isRecord(config) && isRecord(config.projects) ? Object.keys(config.projects) : [];
  } catch {
    return [];
  }
}

/** The real path of each folder below the trusted parents, in order. */
export function workspaceRoots(): string[] {
  const roots = readUserConfig().trustedParents.flatMap((parent) =>
    readdirSync(parent)
      .sort()
      .filter((name) => projectsAt(join(parent, name)).length > 0)
      .map((name) => realpathSync(join(parent, name))),
  );
  return [...new Set(roots)];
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
