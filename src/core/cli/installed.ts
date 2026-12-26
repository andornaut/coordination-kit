// The copy of the kit that a root pins in its `node_modules`.
import { join } from "node:path";

import { readJsonIfExists } from "../files/durable.ts";
import { isRecord } from "../validate.ts";

export const PACKAGE = "@andornaut/coordination-kit";

interface InstalledCopy {
  /** Its CLI file, whether or not it exists. */
  readonly cli: string;
  /** Null when its package.json names none. */
  readonly version: string | null;
}

/** The copy installed at `root`, or undefined without one. */
export function installedCopy(root: string): InstalledCopy | undefined {
  const directory = join(root, "node_modules", PACKAGE);
  const metadata = readJsonIfExists(join(directory, "package.json"));
  if (metadata === undefined) {
    return undefined;
  }
  const version = isRecord(metadata) ? metadata.version : undefined;
  return {
    cli: join(directory, "dist/cli.js"),
    version: typeof version === "string" ? version : null,
  };
}
