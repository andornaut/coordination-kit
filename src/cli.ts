// Dispatch workspace-kit commands. Reports go to stdout; usage errors and
// failures go to stderr.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import workspacePackage from "../package.json" with { type: "json" };
import { runCheck } from "./check.ts";
import {
  EXIT_OK,
  EXIT_PROBLEMS,
  EXIT_REFUSED,
  EXIT_USAGE,
  helpText,
  parseCommandLine,
  UsageError,
} from "./command-line.ts";
import { runInit } from "./init.ts";
import { runPick } from "./pick.ts";
import { runRebind } from "./rebind.ts";
import { Refusal } from "./refusal.ts";
import { runRegroup } from "./regroup.ts";
import { runRestart } from "./restart.ts";
import { runSessionCommand } from "./sessions.ts";
import { runStart } from "./start.ts";
import { runStop } from "./stop.ts";
import { errorMessage } from "./values.ts";
import { runWakeFilter, WAKE_FILTER } from "./wake-filter.ts";

/**
 * Print the version, or with json `{schema: 1, version, distSha256}`, where distSha256 is the
 * SHA-256 of the executing CLI file, as the other kits do.
 */
function printVersion(json: boolean, entry: string): number {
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
 * failure, 2 for usage errors and 3 for a refusal: workspace-kit.json is missing or a
 * session or crew is unknown. entry is the executing CLI file, which --version --format json hashes.
 */
export async function main(args: string[], entry: string): Promise<number> {
  let json = false;
  try {
    if (args[0] === WAKE_FILTER) {
      return await runWakeFilter(args.slice(1));
    }
    const invocation = parseCommandLine(args);
    if (invocation.kind === "help") {
      console.log(helpText(invocation.command));
      return EXIT_OK;
    }
    if (invocation.kind === "version") {
      return printVersion(invocation.json, entry);
    }
    const { request } = invocation;
    json = request.format === "json";
    if (request.command === "init") {
      return runInit({}, request);
    }
    if (request.command === "check") {
      return runCheck({}, request);
    }
    if (request.command === "pick") {
      return await runPick({}, request);
    }
    if (request.command === "start") {
      return await runStart({}, request);
    }
    if (request.command === "restart") {
      return await runRestart({}, request);
    }
    if (request.command === "rebind") {
      return await runRebind({}, request);
    }
    if (request.command === "regroup") {
      return await runRegroup({}, request);
    }
    if (request.command === "stop") {
      return await runStop({}, request);
    }
    return await runSessionCommand({}, request);
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(
        json
          ? JSON.stringify({ error: error.code, reason: error.message, ...error.detail })
          : `workspace-kit: ${error.message} (${error.code})`,
      );
      return EXIT_REFUSED;
    }
    for (const line of errorMessage(error).split("\n").filter(Boolean)) {
      console.error(`workspace-kit: ${line}`);
    }
    if (error instanceof UsageError) {
      const topic = error.command === undefined ? "" : `${error.command} `;
      console.error(`Hint: run workspace-kit ${topic}--help`);
      return EXIT_USAGE;
    }
    return EXIT_PROBLEMS;
  }
}
