// The Coordination Kit root of a folder, and the CLI that serves a root. It imports nothing of Pi
// Roam, so a test can load it.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const isRoot = (folder: string): boolean =>
  existsSync(join(folder, "coordination-kit.json"));

/**
 * The real path of the root that FOLDER belongs to, or null: the nearest folder at or above it that
 * holds a coordination-kit.json, or a workspace link to one.
 */
export function workspaceRoot(folder: string): string | null {
  try {
    for (let at = resolve(folder); ; at = dirname(at)) {
      if (isRoot(at)) {
        return realpathSync(at);
      }
      const link = join(at, ".coordination-kit", "workspace.json");
      if (existsSync(link)) {
        const { root } = JSON.parse(readFileSync(link, "utf8")) as { root: string };
        // The link is relative to the checkout's real path.
        const linked = resolve(realpathSync(at), root);
        return isRoot(linked) ? realpathSync(linked) : null;
      }
      if (at === dirname(at)) {
        return null;
      }
    }
  } catch {
    return null;
  }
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
