// Account for allocated blocks without reading journal or evidence contents.
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  statfsSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { gameLayout, type Layout, LEGACY_STATE_DIR } from "../../core/configuration/layout.ts";
import { STANDALONE_STATE_DIR } from "../../core/configuration/standalone.ts";
import { storeRoot } from "../../store/db.ts";
import { ensure, StoreError } from "../../store/types.ts";

const LIMIT_BYTES = 10_000_000_000;
const BLOCK_BYTES = 512n;
const PATH_INVALID = "history-prune-budget-path-invalid";
const UNVERIFIED = "history-prune-budget-inventory-unverified";

export interface HistoryPruneBudget {
  readonly limitBytes: number;
  readonly allocatedBytes: number;
  readonly additionalBytes: number;
  readonly headroomBytes: number;
  readonly availableBytes: number;
  readonly admitted: boolean;
}

interface AccountRoot {
  readonly path: string;
  readonly optional: boolean;
  readonly directory: boolean;
  readonly excludeGit: boolean;
}

type Name = string | Buffer;

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function isNormalized(path: string): boolean {
  return path !== sep && isAbsolute(path) && resolve(path) === path && !path.includes("\0");
}

function sameIdentity(left: BigIntStats, right: BigIntStats | undefined): boolean {
  return (
    right !== undefined &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode
  );
}

function sameVersion(left: BigIntStats, right: BigIntStats | undefined): boolean {
  return (
    right !== undefined &&
    sameIdentity(left, right) &&
    left.blocks === right.blocks &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs &&
    left.nlink === right.nlink &&
    left.size === right.size
  );
}

function named(path: Name): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function fdPath(fd: number): string {
  return `/proc/self/fd/${fd}`;
}

function childPath(fd: number, name: Name): Name {
  const prefix = fdPath(fd);
  return typeof name === "string"
    ? join(prefix, name)
    : Buffer.concat([Buffer.from(`${prefix}/`), name]);
}

function withDirectory<T>(path: Name, before: BigIntStats, read: (fd: number) => T): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    ensure(sameIdentity(before, fstatSync(fd, { bigint: true })), UNVERIFIED);
    const result = read(fd);
    ensure(sameIdentity(before, named(path)), UNVERIFIED);
    return result;
  } finally {
    closeSync(fd);
  }
}

/** Resolve each directory component through a pinned parent descriptor, without following aliases. */
function withRoot<T>(root: AccountRoot, read: (path: Name, stat: BigIntStats) => T): T | undefined {
  ensure(isNormalized(root.path), PATH_INVALID);
  const parts = root.path.slice(1).split(sep);
  function descend(parent: number, index: number): T | undefined {
    if (root.excludeGit) {
      ensure(named(childPath(parent, ".git")) === undefined, PATH_INVALID);
    }
    const path = childPath(parent, parts[index]!);
    const stat = named(path);
    if (stat === undefined) {
      ensure(root.optional, PATH_INVALID);
      return undefined;
    }
    if (index + 1 < parts.length) {
      ensure(stat.isDirectory(), PATH_INVALID);
      return withDirectory(path, stat, (fd) => descend(fd, index + 1));
    }
    ensure(stat.isDirectory() || (!root.directory && stat.isFile()), PATH_INVALID);
    if (root.excludeGit && stat.isDirectory()) {
      withDirectory(path, stat, (fd) => {
        ensure(named(childPath(fd, ".git")) === undefined, PATH_INVALID);
      });
    }
    return read(path, stat);
  }
  return withDirectory(sep, named(sep)!, (fd) => descend(fd, 0));
}

function allocations(roots: readonly AccountRoot[]): bigint {
  const seen = new Map<string, BigIntStats>();
  let total = 0n;
  function visit(path: Name, before: BigIntStats): void {
    const key = `${before.dev}:${before.ino}`;
    const previous = seen.get(key);
    if (previous !== undefined) {
      ensure(sameVersion(previous, before), UNVERIFIED);
      return;
    }
    ensure(before.blocks >= 0n, UNVERIFIED);
    seen.set(key, before);
    total += before.blocks * BLOCK_BYTES;
    if (before.isDirectory()) {
      withDirectory(path, before, (fd) => {
        for (const name of readdirSync(fdPath(fd), { encoding: "buffer" })) {
          const child = childPath(fd, name);
          const stat = named(child);
          ensure(stat !== undefined, UNVERIFIED);
          visit(child, stat);
        }
        ensure(sameVersion(before, fstatSync(fd, { bigint: true })), UNVERIFIED);
      });
    }
    // Symlink entries are charged as recorded. Their targets are never visited.
    ensure(sameVersion(before, named(path)), UNVERIFIED);
  }
  for (const root of roots) {
    withRoot(root, visit);
  }
  return total;
}

function managedRoots(layout: Layout): string[] {
  return [
    layout.varDir,
    storeRoot(layout),
    join(layout.root, LEGACY_STATE_DIR),
    join(layout.root, STANDALONE_STATE_DIR),
    ...Object.keys(layout.config.games).flatMap((id) => {
      const { busDir, stateDir } = gameLayout(layout, id);
      return [stateDir, busDir];
    }),
  ];
}

function checkedRoot(
  path: string,
  managed: readonly string[],
  sources: readonly string[],
  directory: boolean,
): AccountRoot {
  const external = !managed.some((root) => contains(root, path));
  ensure(
    isNormalized(path) &&
      sources.every((source) => !contains(path, source) && (!external || !contains(source, path))),
    PATH_INVALID,
  );
  return { directory, excludeGit: external, optional: false, path };
}

/** Measure managed allocated blocks and the journal filesystem's available space independently. */
export function historyPruneBudget(
  layout: Layout,
  journalRoot: string,
  additionalBytes: number,
  accountPaths: readonly string[] = [],
): HistoryPruneBudget {
  ensure(
    Number.isSafeInteger(additionalBytes) && additionalBytes >= 0,
    "history-prune-budget-invalid",
  );
  try {
    const managed = [...new Set(managedRoots(layout))];
    const sources = [
      layout.root,
      ...Object.values(layout.config.apps).map(({ path }) => resolve(layout.root, path)),
      ...Object.values(layout.config.kits).map(({ path }) => resolve(layout.root, path)),
    ];
    ensure(
      managed.every(
        (path) => isNormalized(path) && !sources.some((source) => contains(path, source)),
      ),
      PATH_INVALID,
    );
    const journal = checkedRoot(journalRoot, managed, sources, true);
    const extra = accountPaths.map((path) => checkedRoot(path, managed, sources, false));
    const roots = [
      ...managed.map((path): AccountRoot => ({
        directory: true,
        excludeGit: false,
        optional: true,
        path,
      })),
      ...extra,
      journal,
    ];
    const byPath = new Map<string, AccountRoot>();
    for (const root of roots) {
      const previous = byPath.get(root.path);
      byPath.set(
        root.path,
        previous === undefined
          ? root
          : {
              ...root,
              directory: previous.directory || root.directory,
              optional: previous.optional && root.optional,
            },
      );
    }
    const distinct = [...byPath.values()];
    // Validate named roots even when a managed ancestor already covers their blocks.
    const initial = new Map(
      distinct.map((root) => [root.path, withRoot(root, (_path, stat) => stat)] as const),
    );
    const allocated = allocations(
      distinct.filter(
        ({ path }) => !distinct.some((other) => other.path !== path && contains(other.path, path)),
      ),
    );
    const available = withRoot(journal, (path, stat) =>
      withDirectory(path, stat, (fd) => {
        ensure(sameVersion(stat, initial.get(journal.path)), UNVERIFIED);
        const { bavail, bsize } = statfsSync(fdPath(fd), { bigint: true });
        ensure(bavail >= 0n && bsize > 0n, UNVERIFIED);
        return bavail * bsize;
      }),
    );
    ensure(available !== undefined, UNVERIFIED);
    for (const root of distinct) {
      const before = initial.get(root.path);
      const after = withRoot(root, (_path, stat) => stat);
      ensure(before === undefined ? after === undefined : sameVersion(before, after), UNVERIFIED);
    }
    const bytes = Number(allocated);
    ensure(Number.isSafeInteger(bytes), UNVERIFIED);
    return {
      additionalBytes,
      admitted:
        allocated + BigInt(additionalBytes) <= BigInt(LIMIT_BYTES) &&
        BigInt(additionalBytes) <= available,
      allocatedBytes: bytes,
      availableBytes: Number(
        available > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : available,
      ),
      headroomBytes: Math.max(0, LIMIT_BYTES - bytes),
      limitBytes: LIMIT_BYTES,
    };
  } catch (error) {
    if (error instanceof StoreError) {
      throw error;
    }
    throw new StoreError(UNVERIFIED);
  }
}

/** Forecast one pass without changing the operating and staging admission rules. */
export function historyPruneStorageTarget(
  allocatedBytes: number,
  targetBytes: number,
  storage: { readonly reclaimableBytes: number; readonly retainedBytes: number },
) {
  ensure(
    Number.isSafeInteger(targetBytes) &&
      targetBytes > 0 &&
      storage.reclaimableBytes <= allocatedBytes,
    "history-prune-budget-invalid",
  );
  const projectedBytes = allocatedBytes - storage.reclaimableBytes + storage.retainedBytes;
  ensure(Number.isSafeInteger(projectedBytes), "history-prune-budget-invalid");
  return {
    allocatedBytes,
    meetsTarget: projectedBytes <= targetBytes,
    projectedBytes,
    reclaimableBytes: storage.reclaimableBytes,
    reducesStorage: projectedBytes < allocatedBytes,
    retainedBytes: storage.retainedBytes,
    targetBytes,
  };
}
