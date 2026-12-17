import { parseArgs } from "node:util";

import { errorMessage } from "./coordination-cli.ts";
import type { Request } from "./types.ts";

// One table defines every command, its options and its help text.

/** A command line Workspace Kit cannot accept. The CLI exits 2 for it and 1 for other errors. */
export class UsageError extends Error {}

interface OptionSpec {
  type: "string" | "boolean";
  value?: string;
  short?: string;
  description: string;
}

type AddressMode = "optional" | "required" | "none";

interface CommandSpec {
  addresses: AddressMode;
  options: string[];
  title: string;
  description: string;
}

export const options: Record<string, OptionSpec> = {
  harness: {
    type: "string",
    value: "claude|codex",
    description: "Require this harness. Another harness than the registered one needs --no-brief.",
  },
  "no-brief": {
    type: "boolean",
    description:
      "Prepare held sessions: send no startup brief and start no runners. " +
      "The written brief preserves the handoff hold.",
  },
  send: {
    type: "boolean",
    description: "Send the brief after verifying the exact live session.",
  },
  new: {
    type: "boolean",
    description: "Create each Claude conversation with its registered ID instead of resuming it.",
  },
  "handoff-marker": {
    type: "string",
    value: "TEXT",
    description: "Record the original handoff marker on each launched pane.",
  },
  root: {
    type: "string",
    value: "PATH",
    description: "Workspace root. Defaults to the current directory.",
  },
  help: { type: "boolean", short: "h", description: "Show this help." },
};

export const commands: Record<string, CommandSpec> = {
  check: {
    addresses: "optional",
    options: ["harness", "no-brief"],
    title: "Report sessions, role checks, installed kits and delivery.",
    description:
      "Read-only. Print one JSON report and exit 1 if it lists issues. Without ADDRESS, " +
      "check every role. --harness and --no-brief need ADDRESS.",
  },
  brief: {
    addresses: "required",
    options: ["send", "harness", "no-brief"],
    title: "Write the startup brief of each selected role.",
    description:
      "Write each brief under the state directory and print the JSON report. " +
      "--send also sends it to a verified live session.",
  },
  start: {
    addresses: "optional",
    options: ["harness", "no-brief", "new", "handoff-marker"],
    title: "Launch sessions and start the managed delivery runner.",
    description:
      "Keep live sessions, launch missing or exited ones and send each launched session " +
      "its brief. Without ADDRESS, select every role, start the workspace's Delivery Kit " +
      "runner if this workspace manages it and is missing, and resume workspace wakes " +
      "after verifying them all. With ADDRESS, leave the runner alone.",
  },
  stop: {
    addresses: "none",
    options: [],
    title: "Pause wakes, stop the delivery runner and exit sessions.",
    description:
      "Pause workspace wakes, stop the workspace's Delivery Kit runner after it drains if " +
      "this workspace manages it, and exit every registered session. Sessions with a " +
      "pending prompt stay open.",
  },
};

const ADDRESS =
  "A registered app (all its roles) or APP/ROLE address, as coordination-kit role list prints them.";

function spec(command: string): CommandSpec {
  const found = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (found === undefined) {
    throw new UsageError(`Unknown command: ${command}`);
  }
  return found;
}

function synopsis(command: string): string {
  return {
    optional: `${command} [ADDRESS...]`,
    required: `${command} ADDRESS...`,
    none: command,
  }[spec(command).addresses];
}

// Wrap text to 80 columns, indenting continuation lines.
function wrap(text: string, indent: number, first = ""): string {
  const lines = [];
  let line = first;
  for (const word of text.split(" ")) {
    if (line.length > indent && line.length + word.length + 1 > 80) {
      lines.push(line);
      line = " ".repeat(indent);
    }
    line += line.length > indent || line.trim() ? ` ${word}` : word;
  }
  lines.push(line);
  return lines.map((value) => value.trimEnd()).join("\n");
}

function optionLine(name: string): string {
  const option = options[name] as OptionSpec;
  const flag = option.short ? `-${option.short}, --${name}` : `--${name}`;
  const label = option.value ? `${flag} ${option.value}` : flag;
  return wrap(option.description, 28, `  ${label.padEnd(25)}`);
}

export function helpText(command?: string): string {
  if (command === undefined) {
    return [
      "Usage: workspace-kit COMMAND [ADDRESS...] [options]",
      "",
      "Commands:",
      ...Object.keys(commands).map((name) => `  ${synopsis(name).padEnd(20)} ${spec(name).title}`),
      "",
      "Run workspace-kit COMMAND --help for its options.",
    ].join("\n");
  }
  const { addresses, description, options: names } = spec(command);
  return [
    `Usage: workspace-kit ${synopsis(command)} [options]`,
    "",
    wrap(description, 0),
    ...(addresses === "none" ? [] : ["", "Arguments:", wrap(ADDRESS, 11, "  ADDRESS ")]),
    "",
    "Options:",
    ...[...names, "root", "help"].map(optionLine),
  ].join("\n");
}

/** Parse `COMMAND [ADDRESS...] [options]`. Unknown commands and options are usage errors. */
export function parseCommand(argv: string[]): Request {
  const [given, ...args] = argv;
  const command = given ?? "";
  if (!Object.hasOwn(commands, command)) {
    throw new UsageError(`Unknown command: ${given ?? "(none)"}. Run workspace-kit --help.`);
  }
  const { addresses } = spec(command);
  const names = [...spec(command).options, "root", "help"];
  const usage = (problem: string) =>
    new UsageError(`${problem}. Run workspace-kit ${command} --help.`);
  for (const arg of args) {
    if (arg === "--") {
      break;
    }
    const name = arg.startsWith("--")
      ? (arg.slice(2).split("=")[0] ?? "")
      : arg.startsWith("-") && arg !== "-h"
        ? arg
        : null;
    if (name !== null && !names.includes(name)) {
      throw usage(`Unknown option ${arg.split("=")[0]} for ${command}`);
    }
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: Object.fromEntries(
        names.map((name) => {
          const { short, type } = options[name] as OptionSpec;
          return [name, { type, ...(short ? { short } : {}) }];
        }),
      ),
    });
  } catch (error) {
    throw usage(errorMessage(error).split(". ")[0] ?? "");
  }
  const { positionals, values } = parsed;
  const text = (value: string | boolean | (string | boolean)[] | undefined) =>
    typeof value === "string" ? value : undefined;
  const request: Request = {
    command,
    help: values.help === true,
    addresses: [...new Set(positionals)],
    root: text(values.root),
    harness: text(values.harness),
    noBrief: values["no-brief"] === true,
    send: values.send === true,
    newConversation: values.new === true,
    handoffMarker: text(values["handoff-marker"]),
  };
  if (request.help) {
    return request;
  }
  if (addresses === "none" && positionals.length) {
    throw usage(`${command} takes no ADDRESS`);
  }
  if (addresses === "required" && !positionals.length) {
    throw usage(`${command} needs at least one ADDRESS`);
  }
  if (command === "check" && !positionals.length && (request.harness || request.noBrief)) {
    throw usage("--harness and --no-brief need at least one ADDRESS");
  }
  if (request.harness && !["claude", "codex"].includes(request.harness)) {
    throw usage("--harness must be claude or codex");
  }
  if (request.send && request.noBrief) {
    throw usage("--send and --no-brief cannot be combined");
  }
  return request;
}
