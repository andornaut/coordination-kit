// Every state write goes through writeDurable: an exclusive temp file in the target directory,
// fsync, rename over the target, then fsync the directory so the rename itself survives a crash.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** The entry at `path`, or null only when absence is confirmed without a dangling parent. */
export function lstatIfExists(path: string): Stats | null {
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
    // A parent entry exists. Resolving it distinguishes a missing final entry from a dangling
    // parent symlink, which also reports ENOENT for the full path.
    realpathSync(parent);
    return null;
  }
}

/** The real path at `path`, or null only for a confirmed absence. */
export function realpathIfExists(path: string): string | null {
  return lstatIfExists(path) === null ? null : realpathSync(path);
}

export type DurableStage = "synced" | "renamed";

interface DurableOptions {
  /** File mode of the result, applied with fchmod so the umask does not narrow it. */
  readonly mode?: number;
  /** Ownership of the result, applied with fchown before fchmod and publication. */
  readonly owner?: { readonly uid: number; readonly gid: number };
  /** Publish only if the destination does not already exist. */
  readonly exclusive?: boolean;
  /** Test hook: called after the temp file is synced and after the rename. */
  readonly onStage?: (stage: DurableStage, tempPath: string) => void;
}

const DEFAULT_MODE = 0o600;

/** The temp-file name prefix writeDurable uses for `path`, for cleanup by a lock holder. */
export function tempPrefix(path: string): string {
  return `.${basename(path)}.`;
}

/** Whether a process of this machine has PID. Only a confirmed absence is false. */
function processLives(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const STALE_MS = 3_600_000;

/**
 * Whether the writer PID of the temp file `path` was killed. A process in a sandbox does not see
 * those outside, so a PID that looks dead counts only for a file that is an hour old at `now`, in
 * milliseconds. False when that cannot be told.
 */
export function isAbandoned(now: number, path: string, pid: number): boolean {
  try {
    return !processLives(pid) && now - lstatSync(path).mtimeMs > STALE_MS;
  } catch {
    return false;
  }
}

/** The process that writes the temp file NAME for a file with PREFIX, or null for another file. */
function tempWriter(prefix: string, name: string): number | null {
  const own = name.startsWith(prefix)
    ? /^(\d+)\.[0-9a-f]{12}\.tmp$/.exec(name.slice(prefix.length))
    : null;
  return own === null ? null : Number(own[1]);
}

/** Whether NAME is a temp file of writeDurable for `path`. */
export const isTempOf = (path: string, name: string): boolean =>
  tempWriter(tempPrefix(path), name) !== null;

/**
 * Remove the temp files that killed writers of `path` left, as `isAbandoned` tells at `now`. Each
 * write of `path` does it; a command that finds the file complete, and so does not write it, calls
 * this.
 */
export function removeStaleTemps(now: number, path: string): void {
  const directory = dirname(path);
  try {
    for (const name of readdirSync(directory)) {
      const pid = tempWriter(tempPrefix(path), name);
      const temp = join(directory, name);
      if (pid !== null && isAbandoned(now, temp, pid)) {
        unlinkSync(temp);
      }
    }
  } catch {
    // Cleanup is best-effort: the folder can be missing, or another command removed the file first.
  }
}

export function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeDurable(
  path: string,
  data: string | Uint8Array,
  options: DurableOptions = {},
): void {
  const { exclusive = false, mode = DEFAULT_MODE, onStage, owner } = options;
  const directory = dirname(path);
  const temp = join(
    directory,
    `${tempPrefix(path)}${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  let renamed = false;
  try {
    try {
      if (owner !== undefined) {
        fchownSync(fd, owner.uid, owner.gid);
      }
      fchmodSync(fd, mode);
      let offset = 0;
      while (offset < bytes.length) {
        offset += writeSync(fd, bytes, offset, bytes.length - offset);
      }
      fsyncSync(fd);
      // The file just written has the time of now.
      removeStaleTemps(fstatSync(fd).mtimeMs, path);
    } finally {
      closeSync(fd);
    }
    onStage?.("synced", temp);
    if (exclusive) {
      linkSync(temp, path);
      unlinkSync(temp);
    } else {
      renameSync(temp, path);
    }
    renamed = true;
    fsyncDirectory(directory);
    onStage?.("renamed", temp);
  } finally {
    if (!renamed) {
      try {
        unlinkSync(temp);
      } catch {
        // Cleanup is best-effort; an exclusive link may already have published the target.
      }
    }
  }
}

export function writeJsonDurable(path: string, value: unknown, options: DurableOptions = {}): void {
  writeDurable(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

export class JsonFileError extends Error {
  readonly path: string;
  /** The errno category, when the failure came from the filesystem. */
  readonly code?: string;

  constructor(path: string, message: string, code?: string) {
    super(`${path}: ${message}`);
    this.name = "JsonFileError";
    this.path = path;
    if (code !== undefined) {
      this.code = code;
    }
  }
}

/** A JSON file that was read but does not parse. */
export class JsonSyntaxError extends JsonFileError {
  constructor(path: string) {
    super(path, "invalid JSON");
    this.name = "JsonSyntaxError";
  }
}

function parseJson(path: string, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new JsonSyntaxError(path);
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new JsonFileError(path, `cannot read (${code ?? "error"})`, code);
  }
}

export function readJson(path: string): unknown {
  return parseJson(path, readText(path));
}

/** Like readJson, but a missing file returns undefined. Other read errors still throw. */
export function readJsonIfExists(path: string): unknown {
  try {
    return parseJson(path, readText(path));
  } catch (error) {
    if (error instanceof JsonFileError && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}
