// Inventory only the immediate children of explicitly supplied scratch directories.
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { SECRET_KEY_PATTERN } from "../../core/validate.ts";

interface Unavailable {
  readonly path: string;
  readonly reason: string;
}

interface ArtifactPathAudit {
  readonly orphans: readonly string[];
  readonly unavailable: readonly Unavailable[];
}

const STATE_DIRECTORIES = new Set([".coordination-kit", ".local"]);
const PRIVATE_DIRECTORIES = new Set(["faramir", "private", "sops"]);

class PathUnavailable extends Error {}

function restricted(segment: string): boolean {
  return (
    (segment.startsWith(".") && !STATE_DIRECTORIES.has(segment)) ||
    PRIVATE_DIRECTORIES.has(segment.toLowerCase()) ||
    SECRET_KEY_PATTERN.test(segment)
  );
}

function normalized(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path && !path.includes("\0");
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function reason(error: unknown): string {
  if (error instanceof PathUnavailable) {
    return error.message;
  }
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOENT":
      return "missing";
    case "ELOOP":
      return "symlink";
    case "ENOTDIR":
      return "not-directory";
    case "EACCES":
    case "EPERM":
      return "permission-denied";
    default:
      return "unreadable";
  }
}

function named(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function sameDirectory(left: BigIntStats, right: BigIntStats | undefined): boolean {
  return right?.isDirectory() === true && right.dev === left.dev && right.ino === left.ino;
}

function checkEntries(anchor: string, before: BigIntStats): void {
  // The final component yields metadata of the pinned directory, not the descriptor link.
  const after = named(`${anchor}/.`);
  if (
    !sameDirectory(before, after) ||
    before.mtimeNs !== after?.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new PathUnavailable("changed");
  }
}

/** The descriptor path names the already-open directory, so subsequent lookup cannot use an alias. */
function withDirectory<T>(path: string, read: (anchor: string, stat: BigIntStats) => T): T {
  const before = named(path);
  if (before === undefined || !before.isDirectory()) {
    throw new PathUnavailable(
      before === undefined ? "missing" : before.isSymbolicLink() ? "symlink" : "not-directory",
    );
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!sameDirectory(before, fstatSync(fd, { bigint: true }))) {
      throw new PathUnavailable("changed");
    }
    const result = read(`/proc/self/fd/${fd}`, before);
    if (!sameDirectory(before, named(path))) {
      throw new PathUnavailable("changed");
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

function scanRoot(
  root: string,
  tracked: readonly string[],
  otherRoots: readonly string[],
): ArtifactPathAudit {
  if (!normalized(root) || root === sep) {
    throw new PathUnavailable("invalid-path");
  }
  const parts = root.slice(1).split(sep);
  if (parts.some(restricted)) {
    throw new PathUnavailable("restricted-path");
  }
  function descend(path: string, at: number): ArtifactPathAudit {
    return withDirectory(path, (anchor, before) => {
      const next = parts[at];
      if (next !== undefined) {
        return descend(join(anchor, next), at + 1);
      }
      if (named(join(anchor, ".git")) !== undefined) {
        throw new PathUnavailable("checkout");
      }
      const orphans: string[] = [];
      const unavailable: Unavailable[] = [];
      for (const bytes of readdirSync(anchor, { encoding: "buffer" })) {
        const name = bytes.toString();
        if (!Buffer.from(name).equals(bytes)) {
          throw new PathUnavailable("unsupported-entry-name");
        }
        const child = join(root, name);
        if (tracked.some((path) => contains(child, path) || contains(path, child))) {
          continue;
        }
        try {
          if (restricted(name)) {
            throw new PathUnavailable("restricted-path");
          }
          const anchored = join(anchor, name);
          const stat = named(anchored);
          if (stat === undefined) {
            throw new PathUnavailable("missing");
          }
          if (stat.isSymbolicLink()) {
            throw new PathUnavailable("symlink");
          }
          if (stat.isDirectory()) {
            const checkout = withDirectory(anchored, (directory, previous) => {
              const present = named(join(directory, ".git")) !== undefined;
              checkEntries(directory, previous);
              return present;
            });
            if (checkout) {
              throw new PathUnavailable("checkout-parent");
            }
          } else if (!stat.isFile() || stat.nlink !== 1n) {
            throw new PathUnavailable("unsupported-entry");
          }
          if (!otherRoots.some((other) => contains(child, other))) {
            orphans.push(child);
          }
        } catch (error) {
          const failure = reason(error);
          if (failure === "checkout-parent") {
            throw error;
          }
          unavailable.push({ path: child, reason: failure });
        }
      }
      checkEntries(anchor, before);
      return { orphans, unavailable };
    });
  }
  return descend(sep, 0);
}

/** Report unregistered children and unavailable paths without reading artifact contents. */
export function auditArtifactPaths(
  roots: readonly string[],
  tracked: readonly { readonly path: string }[],
): ArtifactPathAudit {
  const distinct = [...new Set(roots)].sort();
  const registered = tracked.map(({ path }) => path);
  if (registered.some((path) => !normalized(path))) {
    return {
      orphans: [],
      unavailable: distinct.map((path) => ({ path, reason: "invalid-registered-path" })),
    };
  }
  const orphans = new Set<string>();
  const unavailable = new Map<string, string>();
  for (const path of distinct) {
    try {
      const result = scanRoot(
        path,
        registered,
        distinct.filter((root) => root !== path && normalized(root)),
      );
      result.orphans.forEach((orphan) => orphans.add(orphan));
      result.unavailable.forEach(({ path, reason }) => unavailable.set(path, reason));
    } catch (error) {
      unavailable.set(path, reason(error));
    }
  }
  return {
    orphans: [...orphans].filter((path) => !unavailable.has(path)).sort(),
    unavailable: [...unavailable.keys()]
      .sort()
      .map((path) => ({ path, reason: unavailable.get(path)! })),
  };
}
