// The link of a project's primary checkout to its workspace, `.coordination-kit/workspace.json`. It
// names only the workspace, whose coordination-kit.json says which projects the checkout has, so it
// counts only while that file lists the checkout. A project inside the root's own repository needs
// none.
import { lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { JsonFileError, JsonSyntaxError, readJson, writeJsonDurable } from "../files/durable.ts";
import {
  checkObject,
  checkRelativePath,
  INVALID_JSON,
  Issues,
  ValidationError,
} from "../validate.ts";
import { CONFIG_FILE_NAME, STATE_DIR_NAME, type WorkspaceConfig } from "./config.ts";
import { ConfigMissing, readConfig } from "./layout.ts";

const LINK_LABEL = `${STATE_DIR_NAME}/workspace.json`;
const WORKSPACE_REPAIR = `restore the workspace and its ${CONFIG_FILE_NAME}, or delete ${LINK_LABEL}`;

/** A checkout whose link does not say which workspace has it. */
export class WorkspaceUnknown extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "WorkspaceUnknown";
  }
}

export const linkFile = (checkout: string): string =>
  join(checkout, STATE_DIR_NAME, "workspace.json");

/** The errno category of a filesystem or JSON read failure. */
function errorCode(error: unknown): string | undefined {
  return error instanceof JsonFileError ? error.code : (error as NodeJS.ErrnoException).code;
}

/** A fixed-label diagnostic. Confirmed invalid, missing or stale state may be replaced by hand. */
function problem(error: unknown, subject: string, repair: string, stale = false): string {
  if (error instanceof ValidationError) {
    return `${subject} is invalid (${error.issues.join("; ")}); ${repair}`;
  }
  if (error instanceof JsonSyntaxError) {
    return `${subject} is invalid (${INVALID_JSON.join("; ")}); ${repair}`;
  }
  const code = errorCode(error);
  if (error instanceof ConfigMissing || code === "ENOENT") {
    const state = stale && !(error instanceof ConfigMissing) ? "is stale" : "is missing";
    return `${subject} ${state}; ${repair}`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `${subject} cannot be read; repair access and retry`;
  }
  return `${subject} cannot be read; retry`;
}

function unknown(error: unknown, subject: string, repair: string, stale = false): WorkspaceUnknown {
  return new WorkspaceUnknown(problem(error, subject, repair, stale), error);
}

/** The entry at `path`, or null only when absence is confirmed without a dangling parent. */
function lstatIfExists(path: string): Stats | null {
  const at = resolve(path);
  try {
    return lstatSync(at);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
    const parent = dirname(at);
    if (parent === at || lstatIfExists(parent) === null) {
      return null;
    }
    // A parent entry exists. Resolving it distinguishes a missing final entry from a dangling
    // parent symlink, which also reports ENOENT for the full path.
    realpathSync(parent);
    return null;
  }
}

/** The real path at `path`, or null only for a confirmed absence. */
function realpathIfExists(path: string): string | null {
  return lstatIfExists(path) === null ? null : realpathSync(path);
}

/** The workspace that the link of `checkout` names, whether or not it has the checkout, or null. */
export function linkedWorkspace(checkout: string): string | null {
  const file = linkFile(checkout);
  try {
    // lstat distinguishes an absent link from a dangling symlink or a failed lookup. Once an entry
    // exists, a read that reports ENOENT is a failure, not permission to create another link.
    if (lstatIfExists(file) === null) {
      return null;
    }
    const value = readJson(file);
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
    throw unknown(error, LINK_LABEL, "restore the file, or delete it", true);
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

/** The real path of each configured checkout, or null only for a confirmed missing path. */
function checkouts(root: string, config: WorkspaceConfig): Map<string, string | null> {
  return new Map(
    Object.entries(config.projects).map(([id, project]) => {
      const real = realpathIfExists(resolve(root, project.path));
      return [id, real === null ? null : repositoryTop(real)];
    }),
  );
}

/**
 * The root of the workspace that has the primary checkout `checkout`: the checkout itself with a
 * coordination-kit.json of its own, else the one that its link names, once that workspace lists it.
 * Null without one, or with a confirmed missing or stale link. Lookup failures throw
 * WorkspaceUnknown.
 */
export function workspaceOf(checkout: string): string | null {
  let real: string;
  try {
    real = realpathSync(checkout);
  } catch (error) {
    throw unknown(error, "the checkout", "restore the checkout and retry");
  }
  let own: string | null;
  try {
    own = realpathIfExists(join(real, CONFIG_FILE_NAME));
  } catch (error) {
    throw unknown(error, "the checkout configuration", "restore the configuration and retry", true);
  }
  if (own !== null) {
    return real;
  }
  const linked = linkedWorkspace(real);
  if (linked === null) {
    return null;
  }
  try {
    const root = realpathIfExists(linked);
    if (root === null) {
      return null;
    }
    const configFile = join(root, CONFIG_FILE_NAME);
    if (realpathIfExists(configFile) === null) {
      return null;
    }
    const config = readConfig(configFile);
    return [...checkouts(root, config).values()].includes(real) ? root : null;
  } catch (error) {
    // A root or configuration that is confirmed absent makes the link stale and repairable. A read
    // that fails after an entry was found remains unknown.
    if (error instanceof ConfigMissing) {
      return null;
    }
    throw unknown(error, "the linked workspace", WORKSPACE_REPAIR, true);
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
  let all: Map<string, string | null>;
  try {
    all = checkouts(root, config);
  } catch (error) {
    throw unknown(error, "the project checkout", "restore the checkout and retry", true);
  }
  const checkout = all.get(project) ?? null;
  const last = [...all.values()].filter((other) => other === checkout).length === 1;
  return checkout !== null && last && linkedWorkspace(checkout) === root
    ? linkFile(checkout)
    : null;
}
