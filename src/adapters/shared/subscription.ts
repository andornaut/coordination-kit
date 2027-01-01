import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { commandEnv, type Subscription } from "../../../extensions/pi-roam/service.ts";
import type { Harness } from "../../registry/schema.ts";

/** The CLI beside the bundle whose `import.meta.url` is URL. */
export const cliBeside = (url: string): string => join(dirname(fileURLToPath(url)), "cli.js");

/**
 * What the wake service runs for the session of HARNESS with CONVERSATION in ROOT, while this process
 * connects it: `wake next` of CLI with the OPTIONS.
 */
export const sessionSubscription = (
  cli: string,
  root: string,
  harness: Harness,
  conversation: string,
  options: readonly string[] = [],
): Subscription => ({
  command: [
    ...[process.execPath, cli, "--workspace", root, "wake", "next"],
    ...["--harness", harness, "--conversation", conversation, "--client", String(process.pid)],
    ...options,
  ],
  cwd: root,
  env: commandEnv(),
});
