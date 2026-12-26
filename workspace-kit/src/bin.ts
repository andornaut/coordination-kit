#!/usr/bin/env node
// The workspace-kit executable: run the CLI with this process's arguments and streams.
import { fileURLToPath, pathToFileURL } from "node:url";

import { main, pinnedCli } from "./cli.ts";

const args = process.argv.slice(2);
const entry = fileURLToPath(import.meta.url);
const pinned = pinnedCli(args, entry, process.env);

if (pinned === undefined) {
  process.exitCode = await main(args, entry);
} else {
  // The workspace's own copy runs in this process, with the same arguments and streams.
  // eslint-disable-next-line no-restricted-syntax -- the path is known only at run time
  await import(pathToFileURL(pinned).href);
}
