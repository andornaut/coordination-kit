// Dispatch workspace-kit commands. Reports go to stdout as JSON; usage errors and
// failures go to stderr as text.
import { helpText, parseCommand, UsageError } from "./command-line.ts";
import { errorMessage } from "./coordination-cli.ts";
import { main as sessions } from "./sessions.ts";
import { main as start } from "./start.ts";
import { main as stop } from "./stop.ts";

/** Run one command line and return its exit code: 2 for usage errors, 1 for other failures. */
export async function main(args: string[]): Promise<number> {
  try {
    if (!args.length || args[0] === "--help" || args[0] === "-h") {
      console.log(helpText());
      return 0;
    }
    const { command } = parseCommand(args);
    if (command === "start") {
      return await start({}, args.slice(1));
    }
    if (command === "stop") {
      return await stop({}, args.slice(1));
    }
    // check sets exitCode 1 when its report lists issues.
    process.exitCode = 0;
    await sessions({}, args);
    return process.exitCode === 1 ? 1 : 0;
  } catch (error) {
    console.error(`workspace-kit: ${errorMessage(error)}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
