// Dispatch workspace-kit commands. Reports go to stdout as JSON; usage errors and
// failures go to stderr.
import { main as check } from "./check.ts";
import {
  EXIT_OK,
  EXIT_PROBLEMS,
  EXIT_REFUSED,
  EXIT_USAGE,
  helpText,
  parseCommand,
  UsageError,
} from "./command-line.ts";
import { errorMessage } from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import { main as sessions } from "./sessions.ts";
import { main as start } from "./start.ts";
import { main as stop } from "./stop.ts";

/**
 * Run one command line and return its exit code: 0 ok, 1 for listed problems or a
 * failure, 2 for usage errors and 3 for a refusal: workspace-kit.json is missing or an ADDRESS
 * is unknown.
 */
export async function main(args: string[]): Promise<number> {
  try {
    if (!args.length || args[0] === "--help" || args[0] === "-h") {
      console.log(helpText());
      return EXIT_OK;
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
