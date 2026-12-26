// Dispatch workspace-kit commands. Reports go to stdout; usage errors, refusals and failures to stderr.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";

import workspacePackage from "../package.json" with { type: "json" };
import { runCheck } from "./check.ts";
import {
  EXIT_OK,
  EXIT_PROBLEMS,
  EXIT_REFUSED,
  EXIT_USAGE,
  helpText,
  parseCommandLine,
  scan,
  UsageError,
  workspaceRoot,
} from "./command-line.ts";
import { runInit } from "./init.ts";
import { installedCli, kitVersions, olderVersion, workspaceCli } from "./installed-kits.ts";
import { runInstruct } from "./instruct.ts";
import { runRebind } from "./rebind.ts";
import { Refusal } from "./refusal.ts";
import { runRegroup } from "./regroup.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { runStatus } from "./status.ts";
import { runStop } from "./stop.ts";
import type { Env } from "./types.ts";
import { errorMessage } from "./values.ts";

/**
 * Print the version, or with JSON also distSha256, the SHA-256 of the executing CLI file, as the other
 * kits do.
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
 * The CLI of the Workspace Kit installed at the root that ARGS name, when it is to run them instead of
 * ENTRY, the executing CLI file. So a copy on PATH runs the version that each workspace pins. `init`
 * goes there only for a newer version, because the `init` of a newer release upgrades the root. ARGS can
 * be ones that only the installed version knows, so they are not checked here.
 */
export function pinnedCli(args: string[], entry: string, env: Env): string | undefined {
  try {
    const { root: given, word } = scan(args);
    const init = args[word] === "init";
    // As in `init`, COORDINATION_KIT_ROOT does not name its root.
    const root = workspaceRoot(init ? {} : env, { root: given });
    const found = installedCli(root, workspaceCli);
    if (!("cli" in found) || realpathSync(found.cli) === realpathSync(entry)) {
      return undefined;
    }
    const { installed, running } = kitVersions(root);
    return init && !olderVersion(running, installed.workspaceKit ?? "") ? undefined : found.cli;
  } catch {
    // The executing CLI reports what is wrong with the root.
    return undefined;
  }
}

/**
 * Run one command line and return its exit code: 0 ok, 1 for listed problems or a failure, 2 for a usage
 * error and 3 for a refusal, such as a missing workspace-kit.json or an unknown session. ENTRY is the
 * executing CLI file, which --version --format json hashes.
 */
export async function main(args: string[], entry: string): Promise<number> {
  let json = false;
  try {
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
    if (request.command === "instruct") {
      return await runInstruct({}, request);
    }
    return await runStatus({}, request);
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
