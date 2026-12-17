#!/usr/bin/env node
import {
  helpText,
  parseCommand,
  UsageError,
} from "../scripts/command-line.mjs";
import { main as sessions } from "../scripts/sessions.mjs";
import { main as start } from "../scripts/start.mjs";

const args = process.argv.slice(2);

try {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    console.log(helpText());
  } else {
    const { command } = parseCommand(args);
    if (command === "start") {
      process.exitCode = await start({}, args.slice(1));
    } else if (command === "stop") {
      const { main: stop } = await import("../scripts/stop.mjs");
      process.exitCode = await stop({}, args.slice(1));
    } else {
      await sessions({}, args);
    }
  }
} catch (error) {
  // Reports go to stdout as JSON; usage errors and failures go to stderr as text.
  console.error(`workspace-kit: ${error.message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
