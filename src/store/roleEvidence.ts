// The pin comes from an independent approval channel. Never discover an app or origin path.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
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
