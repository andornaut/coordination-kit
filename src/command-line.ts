import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

import { CONVERSATION_ID, errorMessage, isHarness } from "./coordination-cli.ts";
import type { Request } from "./types.ts";

// One table defines every command, its options and its help text.

/**
 * A command line Workspace Kit cannot accept. The CLI exits 2 and points to the help of
 * `command`, or to the top-level help when no command is known.
 */
export class UsageError extends Error {
  readonly command: string | undefined;

  constructor(message: string, command?: string) {
    super(message);
    this.command = command;
  }
}

/** Exit codes: problems reported or a failure is 1, usage 2, a refusal 3. */
export const EXIT_OK = 0;
export const EXIT_PROBLEMS = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

/** The workspace root: --root, then COORDINATION_KIT_ROOT, then the current directory. */
export function workspaceRoot(
  env: Record<string, string | undefined>,
  request: Pick<Request, "root">,
): string {
  return realpathSync(request.root ?? (env.COORDINATION_KIT_ROOT || process.cwd()));
}

interface OptionSpec {
  type: "string" | "boolean";
  value?: string;
  short?: string;
  description: string;
}

type AddressMode = "optional" | "required" | "all";

interface CommandSpec {
  addresses: AddressMode;
  options: string[];
  title: string;
  description: string;
}

export const options: Record<string, OptionSpec> = {
  project: {
    type: "string",
    value: "ID",
    description: "Exact native Codex project UUID.",
  },
  harness: {
    type: "string",
    value: "HARNESS",
    description: "Target harness: claude, codex or mistral.",
  },
  pane: {
    type: "string",
    value: "%ID",
    description: "Exact tmux pane ID of the managed Codex frontend.",
  },
  handoff: {
    type: "string",
    value: "ID",
    description:
      "Select the target sessions of this preparing or sent Coordination Kit handoff, on its " +
      "target harness. Without ADDRESS, select all of its roles.",
  },
  send: {
    type: "boolean",
    description: "Send the startup instructions after verifying the exact live session.",
  },
  new: {
    type: "boolean",
    description:
      "Create each Claude or Mistral conversation with its registered ID instead of resuming it. " +
      "With --handoff, each Claude or Mistral target gets a fresh ID instead.",
  },
  "when-idle": {
    type: "boolean",
    description: "Wait up to 10 minutes until each session is idle, then regroup it.",
  },
  all: {
    type: "boolean",
    description: "Select every registered role instead of ADDRESS.",
  },
  root: {
    type: "string",
    value: "DIR",
    description: "Workspace root. Defaults to COORDINATION_KIT_ROOT, then the current directory.",
  },
  format: {
    type: "string",
    value: "json",
    description: "Output format. json, the default, is the only format.",
  },
  help: { type: "boolean", short: "h", description: "Show this help." },
};

/** The options every command line accepts, before or after the command. */
const GLOBAL_OPTIONS = ["root", "format", "help"];

export const commands: Record<string, CommandSpec> = {
  check: {
    addresses: "optional",
    options: [],
    title: "Check the workspace configuration and kit installs.",
    description:
      "Read-only and configuration only. Validate workspace-kit.json, the kits installed at " +
      "the workspace root and their peer ranges, the roles' session names and working " +
      "directories and the notify addresses, and run coordination-kit check and " +
      "delivery-kit check. Read no runtime state. Print one JSON report and exit 1 if it " +
      "lists problems. ADDRESS limits the session name and working directory checks to " +
      "those roles.",
  },
  status: {
    addresses: "optional",
    options: ["handoff"],
    title: "Report sessions, role checks, wakes and the delivery runner.",
    description:
      "Read-only and runtime only. Report each selected session's tmux pane and " +
      "conversation, coordination-kit role check, the workspace wake pause, each role's " +
      "pending questions, active holds and unread messages, and delivery-kit status for " +
      "the runner. Print one JSON report and exit 0. Without ADDRESS, report every role. " +
      "--handoff reports the handoff's target sessions as start --handoff would launch them.",
  },
  pick: {
    addresses: "optional",
    options: [],
    title: "Switch to an existing workspace session in tmux.",
    description:
      "From an attached tmux terminal, choose a verified live session. Single-role apps " +
      "appear under the workspace and multi-role apps under their app. Without ADDRESS, " +
      "show every registered role, including roles with no selectable pane. Press Enter " +
      "without a number to cancel. The picker does not start or change any agent session.",
  },
  instructions: {
    addresses: "required",
    options: ["send", "handoff"],
    title: "Write the startup instructions of each selected role.",
    description:
      "Write each role's startup instructions under the state directory and print the JSON " +
      "report. --send also sends them to a verified live session, and exits 1 when it " +
      "reports an orientation as not-sent or unavailable. Any problem in the report stops " +
      "every send. --handoff writes the held startup instructions of each handoff target " +
      "instead and sends none.",
  },
  start: {
    addresses: "all",
    options: ["all", "handoff", "new"],
    title: "Launch sessions and start the managed delivery runner.",
    description:
      "Keep live sessions, launch missing or exited sessions in their app checkouts, " +
      "send each launched session its startup instructions and name each Codex thread " +
      "after its session. --all selects every role, starts the workspace's Delivery Kit " +
      "runner if this workspace manages it and is missing, and resumes workspace wakes " +
      "after verifying them all. With ADDRESS, leave the runner and wakes alone. " +
      "--handoff prepares held handoff targets: it skips the role check, sends no startup " +
      "instructions, marks each launched pane with the handoff ID and leaves the runner " +
      "and wakes alone. For completed Codex handoffs, relaunch only exact accepted targets " +
      "whose frontend needs the configured launch mode or remote socket.",
  },
  regroup: {
    addresses: "all",
    options: ["all", "when-idle"],
    title: "Put live sessions under their group in the native app.",
    description:
      "Correct the group of each selected live Claude or Codex session without a launch, stop " +
      "or restart, and print one JSON report. A session whose group is verified is left alone. " +
      "A session that is busy, holds a draft, shows a dialog, has a pending question or cannot " +
      "be verified is skipped. The session that runs the command is regrouped once it is idle. " +
      "Exits 1 when a session is skipped or fails.",
  },
  "project-check": {
    addresses: "required",
    options: ["project"],
    title: "Check native Codex project membership for selected roles.",
    description:
      "Read-only. Verify each selected effective Codex role's exact registered thread " +
      "and checkout on the workspace control socket. Print a report and exit 1 if a thread " +
      "is outside the explicitly named project.",
  },
  "project-assign": {
    addresses: "required",
    options: ["project"],
    title: "Assign the selected exact Codex threads to a native project.",
    description:
      "Assign only the explicitly selected effective Codex roles to the exact project ID. " +
      "Requires a compatible Coordination Kit release and revalidates the registry before " +
      "each assignment. Print verified native membership. No session launch or checkout change.",
  },
  "handoff-open": {
    addresses: "required",
    options: ["harness"],
    title: "Open a handoff for an explicitly authorized target pull.",
    description:
      "Internal handoff workflow command. Resolve the selected addresses to exact registered " +
      "roles and open a Coordination Kit handoff using the workspace operator context. " +
      "Print the Coordination Kit receipt. Requires explicit ADDRESS and --harness.",
  },
  rebind: {
    addresses: "optional",
    options: ["pane"],
    title: "Observe an exact managed Codex pane after a native thread change.",
    description:
      "Reconcile the pane with Coordination Kit when Codex starts an unnamed thread, " +
      "and refresh its verified short thread ID. Installed as a pane-local title event handler.",
  },
  stop: {
    addresses: "all",
    options: ["all"],
    title: "Pause wakes, stop the delivery runner and exit sessions.",
    description:
      "--all pauses workspace wakes, stops the workspace's Delivery Kit runner " +
      "once every app is idle if this workspace manages it, and exits every registered session. " +
      "With ADDRESS, exit only those sessions and leave wakes and the runner alone. " +
      "Sessions with a pending prompt stay open.",
  },
};

const ADDRESS =
  "A registered app (all its roles) or APP/ROLE address, as coordination-kit role list prints them.";

/** What a command line asks for: help, the version or a command. */
export type Invocation =
  | { kind: "help"; command: string | undefined }
  | { kind: "version"; json: boolean }
  | { kind: "command"; request: Request };

function spec(command: string): CommandSpec {
  const found = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (found === undefined) {
    throw new UsageError(`Unknown command: ${command}`);
  }
  return found;
}

function synopsis(command: string): string {
  if (command === "help") {
    return "help [COMMAND]";
  }
  if (command === "rebind") {
    return "rebind --pane %ID";
  }
  if (command === "handoff-open") {
    return "handoff-open --harness HARNESS ADDRESS...";
  }
  if (command === "project-check" || command === "project-assign") {
    return `${command} --project ID ADDRESS...`;
  }
  return {
    optional: `${command} [ADDRESS...]`,
    required: `${command} ADDRESS...`,
    all: `${command} ADDRESS...|--all`,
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

function flagLine(label: string, description: string): string {
  return wrap(description, 28, `  ${label.padEnd(25)}`);
}

function optionLine(name: string): string {
  const option = options[name] as OptionSpec;
  const flag = option.short ? `-${option.short}, --${name}` : `--${name}`;
  return flagLine(option.value ? `${flag} ${option.value}` : flag, option.description);
}

const HELP_TITLE = "Show the help of COMMAND, or this help.";

/** The top-level help, or the help of COMMAND, which may be `help`. */
export function helpText(command?: string): string {
  if (command === undefined) {
    return [
      "Usage: workspace-kit COMMAND [ADDRESS...] [options]",
      "",
      "Commands:",
      ...[...Object.keys(commands), "help"].map(
        (name) =>
          `  ${synopsis(name).padEnd(23)} ${name === "help" ? HELP_TITLE : spec(name).title}`,
      ),
      "",
      "Options, accepted before or after COMMAND:",
      ...GLOBAL_OPTIONS.map(optionLine),
      flagLine("--version [--json]", "Print the version, or JSON with the CLI digest."),
      "",
      "Run workspace-kit help COMMAND or workspace-kit COMMAND --help for its options.",
    ].join("\n");
  }
  if (command === "help") {
    return [
      "Usage: workspace-kit help [COMMAND]",
      "",
      wrap("Show the help of COMMAND, as COMMAND --help does, or the top-level help.", 0),
      "",
      "Options:",
      ...GLOBAL_OPTIONS.map(optionLine),
    ].join("\n");
  }
  const { description, options: names } = spec(command);
  return [
    `Usage: workspace-kit ${synopsis(command)} [options]`,
    "",
    wrap(description, 0),
    "",
    ...(command === "rebind" ? [] : ["Arguments:", wrap(ADDRESS, 11, "  ADDRESS "), ""]),
    "Options:",
    ...[...names, ...GLOBAL_OPTIONS].map(optionLine),
  ].join("\n");
}

/** Parse the arguments besides `--version`: only `--json`. */
function parseVersion(args: string[]): { json: boolean } {
  const [first, ...rest] = args;
  const unknown = first === "--json" ? rest[0] : first;
  if (unknown !== undefined) {
    throw new UsageError(`Unknown option ${unknown} for --version`);
  }
  return { json: first === "--json" };
}

/**
 * Find the command word and `--version` before `--`, skipping the value of each option that
 * takes one. `at` is the command's index, or -1.
 */
function scan(argv: string[]): { at: number; version: number } {
  let at = -1;
  let version = -1;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string;
    if (arg === "--") {
      break;
    }
    if (arg === "--version") {
      version = version === -1 ? index : version;
    } else if (arg.startsWith("--") && !arg.includes("=")) {
      if (options[arg.slice(2)]?.type === "string") {
        index++;
      }
    } else if (!arg.startsWith("-") && at === -1) {
      at = index;
    }
  }
  return { at, version };
}

type ParsedValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

/**
 * Parse ARGS against the options NAMES. An unknown option and a --format other than json are
 * usage errors that point to the help of COMMAND.
 */
function parseOptions(
  command: string | undefined,
  names: string[],
  args: string[],
): { positionals: string[]; values: ParsedValues } {
  const usage = (problem: string) => new UsageError(problem, command);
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
      const option = arg.split("=")[0];
      throw usage(command ? `Unknown option ${option} for ${command}` : `Unknown option ${option}`);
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
  const { format } = parsed.values;
  if (format !== undefined && format !== "json") {
    throw usage(`Unsupported --format ${String(format)}: only json is supported`);
  }
  return parsed;
}

const text = (value: string | boolean | (string | boolean)[] | undefined) =>
  typeof value === "string" ? value : undefined;

/** Parse the arguments of COMMAND, which may come before or after it. */
function parseRequest(command: string, args: string[]): Request {
  if (!Object.hasOwn(commands, command)) {
    throw new UsageError(`Unknown command: ${command}`);
  }
  const { addresses } = spec(command);
  const usage = (problem: string) => new UsageError(problem, command);
  const { positionals, values } = parseOptions(
    command,
    [...spec(command).options, ...GLOBAL_OPTIONS],
    args,
  );
  const request: Request = {
    command,
    help: values.help === true,
    addresses: [...new Set(positionals)],
    all: values.all === true,
    root: text(values.root),
    handoff: text(values.handoff),
    send: values.send === true,
    newConversation: values.new === true,
    ...(typeof values.pane === "string" ? { pane: values.pane } : {}),
    ...(isHarness(values.harness) ? { harness: values.harness } : {}),
    ...(values["when-idle"] === true ? { whenIdle: true } : {}),
    ...(typeof values.project === "string" ? { project: values.project } : {}),
  };
  if (request.help) {
    return request;
  }
  if (
    command === "rebind" &&
    (!request.pane || !/^%\d+$/.test(request.pane) || positionals.length)
  ) {
    throw usage("rebind needs --pane %ID and no ADDRESS");
  }
  if (command === "handoff-open" && !request.harness) {
    throw usage("handoff-open needs --harness claude, codex or mistral");
  }
  if (
    (command === "project-check" || command === "project-assign") &&
    (!request.project || !CONVERSATION_ID.test(request.project))
  ) {
    throw usage(`${command} needs --project UUID`);
  }
  if (values.handoff === "") {
    throw usage("--handoff needs an ID");
  }
  const handoff = request.handoff !== undefined;
  if (request.all && positionals.length) {
    throw usage("ADDRESS and --all cannot be combined");
  }
  if (request.all && handoff) {
    throw usage("--all and --handoff cannot be combined");
  }
  if (addresses === "all" && !positionals.length && !request.all && !handoff) {
    const handoffOption = spec(command).options.includes("handoff")
      ? ", --all or --handoff ID"
      : "";
    throw usage(`${command} needs ADDRESS...${handoffOption || " or --all"}`);
  }
  if (addresses === "required" && !positionals.length && !handoff) {
    const handoffOption = spec(command).options.includes("handoff") ? " or --handoff ID" : "";
    throw usage(`${command} needs ADDRESS...${handoffOption}`);
  }
  if (request.send && handoff) {
    throw usage("--send and --handoff cannot be combined");
  }
  return request;
}

/**
 * Parse a whole command line: `[options] COMMAND [ADDRESS...] [options]`, `help [COMMAND]`,
 * `--version [--json]` or `--help`. The options --root, --format and --help may come before or
 * after COMMAND. No arguments ask for the top-level help.
 */
export function parseCommandLine(argv: string[]): Invocation {
  if (!argv.length) {
    return { kind: "help", command: undefined };
  }
  const { at, version } = scan(argv);
  if (version !== -1) {
    return { kind: "version", ...parseVersion(argv.toSpliced(version, 1)) };
  }
  const command = at === -1 ? undefined : (argv[at] as string);
  const args = at === -1 ? argv : argv.toSpliced(at, 1);
  if (command === undefined || command === "help") {
    const { positionals, values } = parseOptions(command, GLOBAL_OPTIONS, args);
    if (command === undefined) {
      // Arguments after -- are never a command.
      if (values.help !== true || positionals.length) {
        throw new UsageError("Missing COMMAND");
      }
      return { kind: "help", command: undefined };
    }
    if (values.help === true) {
      return { kind: "help", command: "help" };
    }
    if (positionals.length > 1) {
      throw new UsageError("help takes at most one COMMAND", "help");
    }
    const [topic] = positionals;
    if (topic !== undefined && topic !== "help" && !Object.hasOwn(commands, topic)) {
      throw new UsageError(`Unknown command: ${topic}`);
    }
    return { kind: "help", command: topic };
  }
  const request = parseRequest(command, args);
  return request.help ? { kind: "help", command } : { kind: "command", request };
}

/** Parse a command line that names a command. Unknown commands and options are usage errors. */
export function parseCommand(argv: string[]): Request {
  const { at } = scan(argv);
  if (at === -1) {
    throw new UsageError("Missing COMMAND");
  }
  return parseRequest(argv[at] as string, argv.toSpliced(at, 1));
}
