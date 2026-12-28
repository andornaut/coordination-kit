// The files that the package ships for a harness to load.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { Io } from "../../core/cli/io.ts";
import { StoreError } from "../../store/types.ts";

/** The harnesses whose own code connects their sessions to the wake service. */
export const RELAY_HARNESSES = ["pi", "pi-roam"] as const;
export type RelayHarness = (typeof RELAY_HARNESSES)[number];

/** What each harness loads, relative to the package root. */
const EXTENSIONS: Readonly<Record<RelayHarness, string>> = {
  pi: "extensions/pi.ts",
  "pi-roam": "extensions/pi-roam",
};

/** The absolute path of the file or folder that `harness` loads. */
export function extensionPath({ entry }: Pick<Io, "entry">, harness: RelayHarness): string {
  const path = entry === undefined ? null : resolve(dirname(entry), "..", EXTENSIONS[harness]);
  if (path === null || !existsSync(path)) {
    throw new StoreError("extension-unavailable");
  }
  return path;
}
