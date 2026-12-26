// The link of a project's primary checkout to its workspace, `.coordination-kit/workspace.json`. It
// names only the workspace, whose coordination-kit.json says which projects the checkout has, so it
// counts only while that file lists the checkout. A project inside the root's own repository needs
// none.
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { JsonSyntaxError, readJsonIfExists, writeJsonDurable } from "../files/durable.ts";
import {
  checkObject,
  checkRelativePath,
  INVALID_JSON,
  Issues,
  ValidationError,
} from "../validate.ts";
import { CONFIG_FILE_NAME, STATE_DIR_NAME, type WorkspaceConfig } from "./config.ts";
import { readConfig } from "./layout.ts";

const LINK_LABEL = `${STATE_DIR_NAME}/workspace.json`;

/** A checkout whose link does not say which workspace has it. */
export class WorkspaceUnknown extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "WorkspaceUnknown";
  }
}

export const linkFile = (checkout: string): string =>
  join(checkout, STATE_DIR_NAME, "workspace.json");

/** The cause phrase of a workspace-link read failure, without its supplied paths. */
function problem(error: unknown): string {
  if (error instanceof ValidationError) {
    return `is invalid (${error.issues.join("; ")})`;
  }
  if (error instanceof JsonSyntaxError) {
    return `is invalid (${INVALID_JSON.join("; ")})`;
  }
  return "cannot be read";
}

/** The workspace that the link of `checkout` names, whether or not it has the checkout, or null. */
export function linkedWorkspace(checkout: string): string | null {
  const file = linkFile(checkout);
  try {
    const value = readJsonIfExists(file);
    if (value === undefined) {
      return null;
    }
    const issues = new Issues();
    if (checkObject(issues, "", { required: ["root", "schema"] }, value)) {
      checkRelativePath(issues, "/root", value.root);
      if (value.schema !== 1) {
        issues.add("/schema", "must be 1");
      }
    }
    issues.throwIfAny(LINK_LABEL);
    return resolve(checkout, (value as { root: string }).root);
  } catch (error) {
    throw new WorkspaceUnknown(
      `${LINK_LABEL} ${problem(error)}; restore the file, or delete it`,
      error,
    );
  }
}

/** The nearest folder at or above `path` that holds a `.git` entry, or null. */
export function repositoryTop(path: string): string | null {
  for (let folder = resolve(path); ; folder = dirname(folder)) {
    if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined) {
      return folder;
    }
    if (folder === dirname(folder)) {
      return null;
    }
  }
}

/** The real path of the checkout of each project of `config` at `root`, or null without one. */
function checkouts(root: string, config: WorkspaceConfig): Map<string, string | null> {
  return new Map(
    Object.entries(config.projects).map(([id, project]) => {
      const path = resolve(root, project.path);
      return [id, existsSync(path) ? repositoryTop(realpathSync(path)) : null];
    }),
  );
}

/**
 * The root of the workspace that has the primary checkout `checkout`: the checkout itself with a
 * coordination-kit.json of its own, else the one that its link names, once that workspace lists it.
 * Null without one. When the workspace that the link names cannot be read, it throws
 * WorkspaceUnknown.
 */
export function workspaceOf(checkout: string): string | null {
  const real = realpathSync(checkout);
  if (existsSync(join(real, CONFIG_FILE_NAME))) {
    return real;
  }
  const linked = linkedWorkspace(real);
  if (linked === null) {
    return null;
  }
  try {
    const root = realpathSync(linked);
    const config = readConfig(join(root, CONFIG_FILE_NAME));
    return [...checkouts(root, config).values()].includes(real) ? root : null;
  } catch (error) {
    throw new WorkspaceUnknown(
      `the linked workspace ${problem(error)}; restore the workspace and its ${CONFIG_FILE_NAME}, ` +
        `or delete ${LINK_LABEL}`,
      error,
    );
  }
}

/** Link `checkout` to the workspace at `root`, both real paths. */
export function writeLink(checkout: string, root: string): void {
  const file = linkFile(checkout);
  mkdirSync(dirname(file), { mode: 0o700, recursive: true });
  writeJsonDurable(file, { root: relative(checkout, root), schema: 1 });
}

/**
 * The link to `root` that goes with `project`: that of its checkout, unless another project is
 * there too.
 */
export function lastLink(root: string, config: WorkspaceConfig, project: string): string | null {
  const all = checkouts(root, config);
  const checkout = all.get(project) ?? null;
  const last = [...all.values()].filter((other) => other === checkout).length === 1;
  return checkout !== null && last && linkedWorkspace(checkout) === root
    ? linkFile(checkout)
    : null;
}
