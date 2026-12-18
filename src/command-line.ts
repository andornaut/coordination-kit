import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

import { errorMessage, isHarness } from "./coordination-cli.ts";
import type { Request } from "./types.ts";

// One table defines every command, its options and its help text.

/** A command line Workspace Kit cannot accept. The CLI exits 2 for it. */
export class UsageError extends Error {}

/** Exit codes: problems reported or a failure is 1, usage 2, a refusal 3. */
export const EXIT_OK = 0;
export const EXIT_PROBLEMS = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

/** The workspace root: --root, then COORDINATION_KIT_ROOT, then the current directory. */
export function workspaceRoot(env: Record<string, string | undefined>, request: Request): string {
  return realpathSync(request.root ?? (env.COORDINATION_KIT_ROOT || process.cwd()));
}

interface OptionSpec {
  type: "string" | "boolean";
  value?: string;
  short?: string;
  description: string;
}

type AddressMode = "optional" | "required";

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
    description:
      "Require this harness. For start and brief, another harness than the registered one " +
      "needs --held.",
  },
  held: {
    type: "boolean",
    description:
      "Prepare a held handoff target: send no startup brief and start no runners. " +
      "The written brief preserves the handoff hold.",
  },
  send: {
    type: "boolean",
    description: "Send the brief after verifying the exact live session.",
  },
  new: {
    type: "boolean",
    description:
      "Create each Claude conversation with its registered ID instead of resuming it. " +
      "With --held, a role with no Claude conversation gets a fresh ID.",
  },
  "handoff-marker": {
    type: "string",
    value: "TEXT",
    description: "Record the original handoff marker on each launched pane.",
  },
  root: {
    type: "string",
    value: "DIR",
    description: "Workspace root. Defaults to COORDINATION_KIT_ROOT, then the current directory.",
  },
  help: { type: "boolean", short: "h", description: "Show this help." },
};

export const commands: Record<string, CommandSpec> = {
  check: {
    addresses: "optional",
    options: [],
    title: "Check the workspace configuration and kit installs.",
    description:
      "Read-only and configuration only. Validate workspace-kit.json, the kits installed at " +
      "the workspace root and their peer ranges, the roles' session names and working " +
      "directories and the notify addresses, and run coordination-kit check, " +
      "coordination-kit status for stale wake channels and delivery-kit check. Print one " +
      "JSON report and exit 1 if it lists problems. ADDRESS limits the session name, working " +
      "directory and stale wake channel checks to those roles.",
  },
  status: {
    addresses: "optional",
    options: ["harness"],
    title: "Report sessions, role checks, wakes and the delivery runner.",
    description:
      "Read-only and runtime only. Report each selected session's tmux pane and " +
      "conversation, coordination-kit role check, the workspace wake pause, each role's " +
      "pending questions, active holds and unread messages, and delivery-kit status for " +
      "the runner. Print one JSON report and exit 0. Without ADDRESS, report every role. " +
      "--harness needs ADDRESS and reports the sessions as they would launch on that " +
      "harness, as handoff preparation inspects them.",
  },
  brief: {
    addresses: "required",
    options: ["send", "harness", "held"],
    title: "Write the startup brief of each selected role.",
    description:
      "Write each brief under the state directory and print the JSON report. " +
      "--send also sends it to a verified live session, and exits 1 when it reports " +
      "a brief as not-sent or unavailable. Any problem in the report stops every send.",
  },
  start: {
    addresses: "optional",
    options: ["harness", "held", "new", "handoff-marker"],
    title: "Launch sessions and start the managed delivery runner.",
    description:
      "Keep live sessions, launch missing or exited sessions in their app checkouts, " +
      "send each launched session its brief and name each Codex thread after its " +
      "session. Without ADDRESS, select every role, start the workspace's Delivery Kit " +
      "runner if this workspace manages it and is missing, and resume workspace wakes " +
      "after verifying them all. With ADDRESS, leave the runner alone.",
  },
  stop: {
    addresses: "optional",
    options: [],
    title: "Pause wakes, stop the delivery runner and exit sessions.",
    description:
      "Without ADDRESS, pause workspace wakes, stop the workspace's Delivery Kit runner " +
      "once every app is idle if this workspace manages it, and exit every registered session. " +
      "With ADDRESS, exit only those sessions and leave wakes and the runner alone. " +
      "Sessions with a pending prompt stay open.",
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
      "Usage: workspace-kit COMMAND [ADDRESS...] [options] [--root DIR]",
      "",
      "Commands:",
      ...Object.keys(commands).map((name) => `  ${synopsis(name).padEnd(20)} ${spec(name).title}`),
      "",
      "Options:",
      `  ${"-h, --help".padEnd(20)} Show this help.`,
      `  ${"--version [--json]".padEnd(20)} Print the version, or JSON with the CLI digest.`,
      "",
      "Run workspace-kit COMMAND --help for its options.",
    ].join("\n");
  }
  const { description, options: names } = spec(command);
  return [
    `Usage: workspace-kit ${synopsis(command)} [options]`,
    "",
    wrap(description, 0),
    "",
    "Arguments:",
    wrap(ADDRESS, 11, "  ADDRESS "),
    "",
    "Options:",
    ...[...names, "root", "help"].map(optionLine),
  ].join("\n");
}

/** Parse the options after `--version`: only `--json`. */
export function parseVersion(args: string[]): { json: boolean } {
  const [first, ...rest] = args;
  const unknown = first === "--json" ? rest[0] : first;
  if (unknown !== undefined) {
    throw new UsageError(`Unknown option ${unknown} for --version. Run workspace-kit --help.`);
  }
  return { json: first === "--json" };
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
    if (name === "no-brief" && names.includes("held")) {
      throw usage("--no-brief is now --held");
    }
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
    held: values.held === true,
    send: values.send === true,
    newConversation: values.new === true,
    handoffMarker: text(values["handoff-marker"]),
  };
  if (request.help) {
    return request;
  }
  if (addresses === "required" && !positionals.length) {
    throw usage(`${command} needs at least one ADDRESS`);
  }
  if (command === "status" && request.harness && !positionals.length) {
    throw usage("--harness needs at least one ADDRESS");
  }
  if (request.harness && !isHarness(request.harness)) {
    throw usage("--harness must be claude or codex");
  }
  if (request.send && request.held) {
    throw usage("--send and --held cannot be combined");
  }
  return request;
}
