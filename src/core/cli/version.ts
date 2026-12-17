// The running CLI's identity: its package version and the sha256 of the dist/cli.js bytes it runs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** The running CLI's identity: its package version and the sha256 of its dist/cli.js bytes. */
export interface CliIdentity {
  readonly version: string;
  readonly distSha256: string;
}

declare const __CK_VERSION__: string;
declare const __CK_DIST_SHA256__: string;

/** The version a CLI run from source reports; builds replace it with the package version. */
const SOURCE_VERSION = "0.0.0-source";
export const VERSION = typeof __CK_VERSION__ === "string" ? __CK_VERSION__ : SOURCE_VERSION;
/** The digest a CLI run from source reports, since no dist/cli.js runs: 64 zeros. */
const SOURCE_DIGEST = "0".repeat(64);

const digests = new Map<string, string>();

/**
 * Hash the executing CLI when a path is available. The managed library reports the CLI digest
 * embedded when both artifacts were built together.
 */
export function cliIdentity(entry: string | undefined): CliIdentity {
  if (entry === undefined || VERSION === SOURCE_VERSION) {
    return {
      distSha256: typeof __CK_DIST_SHA256__ === "string" ? __CK_DIST_SHA256__ : SOURCE_DIGEST,
      version: VERSION,
    };
  }
  let digest = digests.get(entry);
  if (digest === undefined) {
    digest = createHash("sha256").update(readFileSync(entry)).digest("hex");
    digests.set(entry, digest);
  }
  return { distSha256: digest, version: VERSION };
}
