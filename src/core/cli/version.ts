// The running CLI's identity: its package version and the sha256 of the dist/cli.js bytes it runs.
import { readFileSync } from "node:fs";

import { sha256Hex } from "../ids.ts";

/** The running CLI's identity: its package version and the sha256 of its dist/cli.js bytes. */
export interface CliIdentity {
  readonly version: string;
  readonly distSha256: string;
}

declare const __CK_VERSION__: string;

/** The version a CLI run from source reports; builds replace it with the package version. */
const SOURCE_VERSION = "0.0.0-source";
export const VERSION = typeof __CK_VERSION__ === "string" ? __CK_VERSION__ : SOURCE_VERSION;
declare const __CK_INTERFACE__: number;

/**
 * The number of the interface the other kits use, `coordinationKitInterface` of package.json; 0
 * from source. docs/reference/commands.md lists what it covers.
 */
export const INTERFACE = typeof __CK_INTERFACE__ === "number" ? __CK_INTERFACE__ : 0;
/** The digest a CLI run from source reports, since no dist/cli.js runs: 64 zeros. */
export const SOURCE_DIGEST = "0".repeat(64);

const digests = new Map<string, string>();

/** Hash the executing CLI when a path is available. */
export function cliIdentity(entry: string | undefined): CliIdentity {
  if (entry === undefined || VERSION === SOURCE_VERSION) {
    return { distSha256: SOURCE_DIGEST, version: VERSION };
  }
  let digest = digests.get(entry);
  if (digest === undefined) {
    digest = sha256Hex(readFileSync(entry));
    digests.set(entry, digest);
  }
  return { distSha256: digest, version: VERSION };
}
