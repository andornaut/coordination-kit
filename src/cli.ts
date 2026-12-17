// Dispatch workspace-kit commands. Reports go to stdout as JSON; usage errors and
// failures go to stderr.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import workspacePackage from "../package.json" with { type: "json" };
import { main as check } from "./check.ts";
import {
  EXIT_OK,
  EXIT_PROBLEMS,
  EXIT_REFUSED,
  EXIT_USAGE,
  helpText,
  parseCommand,
  parseVersion,
  UsageError,
} from "./command-line.ts";
import { errorMessage } from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import { main as sessions } from "./sessions.ts";
import { main as start } from "./start.ts";
import { main as stop } from "./stop.ts";

/**
 * Print the version, or with --json `{schema: 1, version, distSha256}`, where distSha256 is the
 * SHA-256 of the executing CLI file, like `coordination-kit --version --json`.
 */
function printVersion(args: string[], entry: string): number {
  const { json } = parseVersion(args);
  if (!json) {
    console.log(workspacePackage.version);
    return EXIT_OK;
  }
  const distSha256 = createHash("sha256").update(readFileSync(entry)).digest("hex");
  console.log(JSON.stringify({ schema: 1, version: workspacePackage.version, distSha256 }));
  return EXIT_OK;
}

/**
 * Run one command line and return its exit code: 0 ok, 1 for listed problems or a
 * failure, 2 for usage errors and 3 for a refusal: workspace-kit.json is missing or an ADDRESS
 * is unknown. entry is the executing CLI file, which --version --json hashes.
 */
export async function main(args: string[], entry: string): Promise<number> {
  try {
    if (!args.length || args[0] === "--help" || args[0] === "-h") {
      console.log(helpText());
      return EXIT_OK;
    }
    if (args[0] === "--version") {
      return printVersion(args.slice(1), entry);
    }
    const { command } = parseCommand(args);
    if (command === "check") {
      return check({}, args.slice(1));
    }
    if (command === "start") {
      return await start({}, args.slice(1));
    }
    if (command === "stop") {
      return await stop({}, args.slice(1));
    }
    return await sessions({}, args);
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(JSON.stringify({ schema: 1, error: error.code, ...error.detail }));
      return EXIT_REFUSED;
    }
    console.error(`workspace-kit: ${errorMessage(error)}`);
    return error instanceof UsageError ? EXIT_USAGE : EXIT_PROBLEMS;
  }
}
