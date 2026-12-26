import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The private file of conversation ID with SUFFIX in the state directory. */
export const frontendFile = (stateDir: string, id: string, suffix: string): string =>
  resolve(stateDir, "session-frontends", `${id}.${suffix}`);

/** Replace an owned private file, or create it. */
export function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.())) {
    throw new Error(`${path} is not an owned file`);
  }
  const temporary = `${path}.${process.pid}.tmp`;
  // A crash can have left the file of a process that had this PID.
  rmSync(temporary, { force: true });
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** The parsed JSON of a private file, or null when it is absent, unreadable or invalid. */
export function readPrivateJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}
