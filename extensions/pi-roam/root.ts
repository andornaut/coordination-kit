// The Coordination Kit root of a folder, and the CLI that serves a root. It imports nothing of Pi
// Roam, so a test can load it.
import { existsSync, lstatSync, readFileSync, realpathSync, type Stats, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** The entry at `path`, or null only when absence is confirmed without a dangling parent. */
function lstatIfExists(path: string): Stats | null {
  const at = resolve(path);
  try {
    return lstatSync(at);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const parent = dirname(at);
    if (parent === at || lstatIfExists(parent) === null) {
      return null;
    }
    // Resolving the parent distinguishes a missing final entry from a dangling parent symlink.
    realpathSync(parent);
    return null;
  }
}

/** The real path at `path`, or null only for a confirmed absence. */
function realpathIfExists(path: string): string | null {
  return lstatIfExists(path) === null ? null : realpathSync(path);
}

/** Whether FOLDER holds a regular coordination-kit.json. Lookup failures throw. */
export function isRoot(folder: string): boolean {
  const config = realpathIfExists(join(folder, "coordination-kit.json"));
  return config !== null && statSync(config).isFile();
}

/**
 * The real path of the root that FOLDER belongs to, or null only for confirmed absence: the nearest
 * folder at or above it that holds a coordination-kit.json, or a workspace link to one. Lookup
 * failures throw.
 */
export function workspaceRoot(folder: string): string | null {
  for (let at = resolve(folder); ; at = dirname(at)) {
    if (isRoot(at)) {
      return realpathSync(at);
    }
    const link = join(at, ".coordination-kit", "workspace.json");
    if (lstatIfExists(link) !== null) {
      const { root } = JSON.parse(readFileSync(link, "utf8")) as { root: unknown };
      if (typeof root !== "string" || root === "") {
        throw new Error(".coordination-kit/workspace.json root must be a non-empty string");
      }
      // The link is relative to the checkout's real path.
      const linked = resolve(realpathSync(at), root);
      const real = realpathIfExists(linked);
      return real !== null && isRoot(real) ? real : null;
    }
    if (at === dirname(at)) {
      return null;
    }
  }
}

/** Whether ROOT is an absolute, real Coordination Kit root. Lookup failures throw. */
export function canonicalWorkspaceRoot(root: string): string {
  if (!isAbsolute(root)) {
    throw new Error("workspaceRoot must be an absolute path");
  }
  if (realpathSync(root) !== root) {
    throw new Error("workspaceRoot must be unchanged by realpathSync");
  }
  if (!isRoot(root)) {
    throw new Error("workspaceRoot is not a Coordination Kit root");
  }
  return root;
}

declare const canonicalFolderBrand: unique symbol;

/** A destination path returned by canonicalFolder, not an unchecked input path. */
export type CanonicalFolder = string & { readonly [canonicalFolderBrand]: true };

/**
 * The absolute real existing destination for both root lookup and the subsequent make or move.
 * Missing paths, dangling links, permissions and malformed paths propagate as errors.
 */
export function canonicalFolder(folder: string): CanonicalFolder {
  if (folder === "" || !isAbsolute(folder) || folder.includes("\0")) {
    throw new Error("folder must be a non-empty absolute path without NUL");
  }
  const real = realpathSync(folder);
  if (!statSync(real).isDirectory()) {
    throw new Error("folder is not a directory");
  }
  return real as CanonicalFolder;
}

/** Every caller identity variable shared with the CLI and the wake relay. */
export const CALLER_VARIABLES = [
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "PI_SESSION_ID",
  "PI_ROAM_SESSION_ID",
  "COORDINATION_KIT_VIBE_ADDRESS",
  "PI_SESSION_FILE",
  "VIBE_SESSION",
] as const;

/** The shell prefix for a bash command whose root and session have both been confirmed. */
export function shellPrefix(root: string, session: string): string {
  return [
    "unset COORDINATION_KIT_ROOT",
    ...CALLER_VARIABLES.map((name) => `unset ${name}`),
    `export PI_ROAM_SESSION_ID=${shellQuote(session)}`,
    `export COORDINATION_KIT_ROOT=${shellQuote(root)}`,
    "",
  ].join("\n");
}

/** One shell word, with every character except NUL preserved literally. */
function shellQuote(value: string): string {
  if (value.includes("\0")) {
    throw new Error("shell values must not contain NUL");
  }
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Whether the registry of ROOT, a real path, has one of SESSIONS. Nothing of a root runs without
 * one: a checkout from elsewhere cannot know a session's random ID. A registry behind a symbolic
 * link counts as none, because the link could lead to any file that has the ID.
 */
export function hasSession(root: string, sessions: readonly string[]): boolean {
  const file = join(root, ".coordination-kit", "registry.json");
  try {
    if (realpathSync(file) !== file) {
      return false;
    }
    const registry = readFileSync(file, "utf8");
    return sessions.some((session) => registry.includes(`"${session}"`));
  } catch {
    return false;
  }
}

/** The CLI installed in ROOT, whose version the root's files have, else that of the package PKG. */
export function rootCli(root: string, pkg: string): string {
  const own = join(root, "node_modules", "@andornaut", "coordination-kit", "dist", "cli.js");
  return existsSync(own) ? own : join(pkg, "dist", "cli.js");
}
