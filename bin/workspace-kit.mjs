#!/usr/bin/env node
import { main as sessions } from "../scripts/sessions.mjs";
import { main as start } from "../scripts/start.mjs";

const commands = ["plan", "check", "brief", "resume", "start", "stop"];
const args = process.argv.slice(2);
const command = args[0];

try {
  if (!command || command === "--help" || command === "-h") {
    console.log(
      "Usage: workspace-kit <plan|check|brief|resume|start|stop> [--root DIR] [options]",
    );
  } else if (!commands.includes(command)) {
    throw new Error(`Unknown command: ${command}. Run workspace-kit --help.`);
  } else if (command === "start") {
    process.exitCode = await start({}, args.slice(1));
  } else if (command === "stop") {
    const { main: stop } = await import("../scripts/stop.mjs");
    process.exitCode = await stop({}, args.slice(1));
  } else {
    await sessions({}, args);
  }
} catch (error) {
  console.error(`workspace-kit: ${error.message}`);
  process.exitCode = 1;
}
