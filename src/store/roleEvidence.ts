// The pin comes from an independent approval channel. Never discover an app or origin path.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { relative } from "node:path";

import { sha256 } from "./eventCodec.ts";
import { ensure } from "./types.ts";

export interface PinnedEvidence {
  readonly file: string;
  readonly expected: string;
}

export function pinnedEvidence(
  root: string,
  origin: string,
  kind:
    | "checkout-rebind"
    | "reports"
    | "supersession"
    | "carry-forward"
    | "cutover"
    | "drain"
    | "replacement"
    | "predecessor",
  input: PinnedEvidence,
): unknown {
  const { expected, file } = input;
  for (const base of [root, origin]) {
    ensure(relative(base, file).startsWith("../"), `${kind}-location`);
  }
  ensure(realpathSync(file) === file, `${kind}-location`);
  const stat = lstatSync(file);
  ensure(stat.isFile() && stat.nlink === 1, `${kind}-location`);
  const bytes = readFileSync(file);
  ensure(sha256(bytes) === expected, `${kind}-digest`);
  return JSON.parse(bytes.toString("utf8"));
}

// Exclusive publication links the synced temp before unlinking its temporary name.
// Only a prepare retry may finish that exact interrupted link pair.
export function readback(
  path: string,
  bytes: Buffer,
  temps: readonly string[],
  prepare: boolean,
  conflict: string,
) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const sameFile = (name: string) => {
      const current = lstatSync(name);
      return current.isFile() && current.dev === stat.dev && current.ino === stat.ino;
    };
    const sibling = prepare && stat.nlink === 2 ? temps.find(sameFile) : undefined;
    ensure(
      stat.isFile() &&
        (stat.nlink === 1 || sibling) &&
        sameFile(path) &&
        stat.size === bytes.length &&
        readFileSync(fd).equals(bytes),
      conflict,
    );
    if (sibling) {
      ensure(sameFile(sibling), conflict);
      unlinkSync(sibling);
    }
    ensure(fstatSync(fd).nlink === 1 && sameFile(path), conflict);
  } finally {
    closeSync(fd);
  }
}
