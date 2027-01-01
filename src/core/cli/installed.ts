// The copy of the kit that a root pins in its `node_modules`, or the command that it uses instead.
import { dirname, join } from "node:path";

import { INSTALL_COMMAND, kitCommandFile, usesCommand } from "../../../extensions/pi-roam/root.ts";
import { readJsonIfExists } from "../files/durable.ts";
import { isRecord } from "../validate.ts";
import { VERSION } from "./version.ts";

export const PACKAGE = "@andornaut/coordination-kit";

/** What npm installs as the release of the running copy. */
export const RUNNING_RELEASE = `${PACKAGE}@${VERSION}`;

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
 * The file of the user's `coordination-kit` command: the one that this process was called by, else the first on
 * `path`, or undefined without one. The kit prints the command by its path, and a shell can find another one
 * first. The entry point has already put the folders of `searchPath` and the usual ones on PATH.
 */
export function userCommand(path = ""): string | undefined {
  const called = process.argv[1] ?? "";
  return (
    (kitCommandFile([dirname(called)]) === called ? called : kitCommandFile(path.split(":"))) ??
    undefined
  );
}

/** What else can be wrong with a file of `root` that this kit cannot read, when no pin fits the two. */
export const outdatedCommand = (root: string): readonly string[] =>
  usesCommand(root)
    ? [`or the coordination-kit command, ${VERSION}, is too old for it: ${INSTALL_COMMAND}`]
    : [];
