#!/usr/bin/env node
import { main as sessions } from "../scripts/sessions.mjs";
import { main as start } from "../scripts/start.mjs";

const commands = ["plan", "check", "brief", "resume", "start"];
const args = process.argv.slice(2);
const command = args[0];

try {
  if (!command || command === "--help" || command === "-h") {
    console.log(
      "Usage: app-coordinator <plan|check|brief|resume|start> [--root DIR] [options]",
    );
  } else if (!commands.includes(command)) {
    throw new Error(`Unknown command: ${command}. Run app-coordinator --help.`);
  } else if (command === "start") {
    process.exitCode = await start({}, args.slice(1));
  } else {
    await sessions({}, args);
  }
} catch (error) {
  console.error(`app-coordinator: ${error.message}`);
  process.exitCode = 1;
}
