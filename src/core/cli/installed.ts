// The copy of the kit that a root pins in its `node_modules`, or the command that it uses instead.
import { join } from "node:path";

import { INSTALL_COMMAND, kitCommandFile, usesCommand } from "../../../extensions/pi-roam/root.ts";
import { readJsonIfExists } from "../files/durable.ts";
import { isRecord } from "../validate.ts";
import { VERSION } from "./version.ts";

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

/**
 * The file of the user's `coordination-kit` command on `path`, or undefined without one. The entry point has
 * already put the folders of `searchPath` and the usual ones on the PATH of this process.
 */
export const userCommand = (path = ""): string | undefined =>
  kitCommandFile(path.split(":")) ?? undefined;

/** What else can be wrong with a file of `root` that this kit cannot read, when no pin fits the two. */
export const outdatedCommand = (root: string): readonly string[] =>
  usesCommand(root)
    ? [`or the coordination-kit command, ${VERSION}, is too old for it: ${INSTALL_COMMAND}`]
    : [];
