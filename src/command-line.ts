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
  /** It can be given more than once. */
  multiple?: true;
  description: string;
}

/**
 * What a command acts on: sessions, by default every one (`optional`) or only as selected
 * (`required`), `crews`, `apps`, or the session in a `pane`.
 */
type SelectionMode = "optional" | "required" | "crews" | "apps" | "pane";

interface CommandSpec {
  selects: SelectionMode;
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
  pane: {
    type: "string",
    value: "%ID",
    description: "Exact tmux pane ID of the managed Codex frontend.",
  },
  send: {
    type: "boolean",
    description: "Send the startup instructions after verifying the exact live session.",
  },
  "when-idle": {
    type: "boolean",
    description: "Wait up to 10 minutes until each session is idle, then regroup it.",
  },
  now: {
    type: "boolean",
    description: "Interrupt a running turn at once instead of waiting for its end.",
  },
  count: {
    type: "string",
    value: "N",
    description: "The least number of sessions of the harness in each crew. Defaults to 1.",
  },
  trust: {
    type: "string",
    value: "PATH",
    multiple: true,
    description:
      "The user agreed that the harness trusts exactly this directory. Can be given more than once.",
  },
  app: {
    type: "string",
    value: "PATH",
    multiple: true,
    description: "The primary checkout of an app. Can be given more than once.",
  },
  harness: {
    type: "string",
    value: "HARNESS",
    description: "claude, codex, mistral, pi or pi-roam. Except in start, it limits the selection.",
  },
  crew: {
    type: "string",
    value: "CREW",
    description: "Select the sessions of one crew instead of NAME.",
  },
  all: {
    type: "boolean",
    description: "Select every session instead of NAME.",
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
  init: {
    selects: "apps",
    options: ["app"],
    title: "Set up a workspace root, or add an app to it.",
    description:
      "Install the kits that are missing at the root, a primary Git checkout, at the versions " +
      "of this release. Create coordination-kit.json and workspace-kit.json where they do not " +
      "exist, register each app, and run check. Print one JSON report with the changed files " +
      "and the command that starts the sessions. Repeating it changes nothing, and an existing " +
      "setting is kept. It commits nothing and starts no session.",
  },
  check: {
    selects: "optional",
    options: ["crew", "harness", "all"],
    title: "Check the workspace configuration and kit installs.",
    description:
      "Read-only and configuration only. Validate workspace-kit.json, the kits installed at " +
      "the workspace root and their peer ranges, the crews' working directories and the " +
      "notify addresses, and run coordination-kit check and delivery-kit check. Read no " +
      "runtime state. Print one JSON report and exit 1 if it lists problems. A selection " +
      "limits the working directory checks to the crews of those sessions.",
  },
  status: {
    selects: "optional",
    options: ["crew", "harness", "all"],
    title: "Report sessions, crews, wakes and the delivery runner.",
    description:
      "Read-only and runtime only. Report each selected session's tmux pane, conversation " +
      "and group, coordination-kit crew check, the workspace wake pause, each crew's " +
      "pending questions, active holds and unread messages, and delivery-kit status for " +
      "the runner. Print one JSON report and exit 0. Without a selection, report every " +
      "session.",
  },
  pick: {
    selects: "optional",
    options: ["crew", "harness", "all"],
    title: "Switch to an existing workspace session in tmux.",
    description:
      "From an attached tmux terminal, choose a verified live session. The crew of a " +
      "single-crew app appears under the workspace and the others under their app. Without " +
      "a selection, show every session, including those with no selectable pane. Press " +
      "Enter without a number to cancel. The picker does not start or change any session.",
  },
  instructions: {
    selects: "required",
    options: ["send", "crew", "harness", "all"],
    title: "Write the startup instructions of each selected session.",
    description:
      "Write each session's startup instructions under the state directory and print the " +
      "JSON report. --send also sends them to each verified live session, and exits 1 when " +
      "it reports an orientation as not-sent or unavailable.",
  },
  start: {
    selects: "crews",
    options: ["harness", "count", "trust"],
    title: "Start the sessions of a harness in each crew.",
    description:
      "In each CREW, by default every crew, launch the harness's sessions that do not run " +
      "and resume their conversations, and create sessions until the crew has --count of " +
      "that harness. Running sessions and those of other harnesses are left alone, so " +
      "repeating it changes nothing. It is also the recovery after a crash. Each launched " +
      "session gets its startup instructions. A directory that the harness does not trust " +
      "yet needs the user's agreement: --trust, or their answer at a terminal. Wakes " +
      "resume once every selected session is live. Without CREW, also start the " +
      "workspace's Delivery Kit runner if this workspace manages it.",
  },
  stop: {
    selects: "required",
    options: ["crew", "harness", "all", "now"],
    title: "End sessions within a bounded time.",
    description:
      "Wait for a running turn to end, for at most stopTimeoutSeconds of workspace-kit.json, " +
      "then interrupt it and exit the client, and end a client that does not exit with " +
      "SIGTERM and then SIGKILL. Drafts, open dialogs and pending questions do not delay it. " +
      "The sessions stay in their crews, and the next start resumes their conversations. " +
      "--all also pauses workspace wakes and stops the workspace's Delivery Kit runner if " +
      "this workspace manages it.",
  },
  regroup: {
    selects: "required",
    options: ["crew", "harness", "all", "when-idle"],
    title: "Put live sessions under their group in the native app.",
    description:
      "Correct the group of each selected live Claude or Codex session without a launch, stop " +
      "or restart, and print one JSON report. A session whose group is verified is left alone. " +
      "A session that is busy, holds a draft, shows a dialog, has a pending question or cannot " +
      "be verified is skipped. The session that runs the command is regrouped once it is idle. " +
      "Exits 1 when a session is skipped or fails.",
  },
  "project-check": {
    selects: "required",
    options: ["project", "crew", "all"],
    title: "Check the native project of Codex sessions.",
    description:
      "Read-only. Verify the exact conversation and checkout of each selected Codex session " +
      "on the workspace control socket. Print a report and exit 1 if one is outside the " +
      "explicitly named project.",
  },
  "project-assign": {
    selects: "required",
    options: ["project", "crew", "all"],
    title: "Assign Codex sessions to a native project.",
    description:
      "Assign the conversations of the selected Codex sessions to the exact project ID, and " +
      "check each session again before its assignment. Print verified native membership. No " +
      "session launch or checkout change.",
  },
  rebind: {
    selects: "pane",
    options: ["pane"],
    title: "Observe an exact managed Codex pane after a native thread change.",
    description:
      "Reconcile the pane with Coordination Kit when Codex starts an unnamed thread, " +
      "and refresh its verified short thread ID. Installed as a pane-local title event handler.",
  },
};

const NAME: [string, string] = [
  "  NAME    ",
  "A session name, as coordination-kit crew list prints it.",
];
const ARGUMENTS: Record<SelectionMode, [string, string] | null> = {
  optional: NAME,
  required: NAME,
  crews: ["  CREW    ", "A crew address, as coordination-kit crew list prints it."],
  apps: null,
  pane: null,
};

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
  const { options: names, selects } = spec(command);
  const project = names.includes("project") ? " --project ID" : "";
  const harness = names.includes("harness") ? "|--harness H" : "";
  const selection = {
    pane: "--pane %ID",
    apps: "--app PATH...",
    crews: "[CREW...] --harness HARNESS",
    optional: `[NAME...|--crew C${harness}]`,
    required: `NAME...|--crew C${harness}|--all`,
  }[selects];
  return `${command}${project} ${selection}`;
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
      "Usage: workspace-kit COMMAND [ARGUMENT...] [options]",
      "",
      "Commands:",
      ...[...Object.keys(commands), "help"].map(
        (name) => `  ${name.padEnd(23)} ${name === "help" ? HELP_TITLE : spec(name).title}`,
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
  const { description, options: names, selects } = spec(command);
  const argument = ARGUMENTS[selects];
  return [
    `Usage: workspace-kit ${synopsis(command)} [options]`,
    "",
    wrap(description, 0),
    "",
    ...(argument ? ["Arguments:", wrap(argument[1], 11, argument[0]), ""] : []),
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
          const { multiple, short, type } = options[name] as OptionSpec;
          return [name, { type, ...(short ? { short } : {}), ...(multiple ? { multiple } : {}) }];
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
  const { options: names, selects } = spec(command);
  const usage = (problem: string) => new UsageError(problem, command);
  const { positionals, values } = parseOptions(command, [...names, ...GLOBAL_OPTIONS], args);
  const given = [...new Set(positionals)];
  const [count = "1", crew, harness, pane, project] = [
    values.count,
    values.crew,
    values.harness,
    values.pane,
    values.project,
  ].map(text);
  const all = values.all === true;
  if (harness !== undefined && !isHarness(harness)) {
    throw usage(`Unknown harness ${harness}: use claude, codex, mistral, pi or pi-roam`);
  }
  if (!/^[1-9]\d?$/.test(count)) {
    throw usage("--count must be a whole number from 1 to 99");
  }
  const request: Request = {
    command,
    help: values.help === true,
    names: selects === "crews" ? [] : given,
    crews: selects === "crews" ? given : [],
    all,
    root: text(values.root),
    send: values.send === true,
    now: values.now === true,
    whenIdle: values["when-idle"] === true,
    count: Number(count),
    trust: Array.isArray(values.trust) ? values.trust.map(String) : [],
    apps: Array.isArray(values.app) ? values.app.map(String) : [],
    ...(crew === undefined ? {} : { crew }),
    ...(harness === undefined ? {} : { harness }),
    ...(pane === undefined ? {} : { pane }),
    ...(project === undefined ? {} : { project }),
  };
  if (request.help) {
    return request;
  }
  if (selects === "pane" && (!/^%\d+$/.test(pane ?? "") || given.length)) {
    throw usage(`${command} needs --pane %ID and no argument`);
  }
  if (selects === "apps" && (!request.apps.length || given.length)) {
    throw usage(`${command} needs --app PATH and no argument`);
  }
  if (names.includes("project") && !CONVERSATION_ID.test(project ?? "")) {
    throw usage(`${command} needs --project UUID`);
  }
  if (selects === "crews" && harness === undefined) {
    throw usage(`${command} needs --harness claude, codex, mistral, pi or pi-roam`);
  }
  if (selects === "optional" || selects === "required") {
    const filtered = crew !== undefined || harness !== undefined;
    if ([given.length > 0, filtered, all].filter(Boolean).length > 1) {
      throw usage("Select sessions by NAME, by --crew and --harness, or with --all");
    }
    if (selects === "required" && !given.length && !filtered && !all) {
      throw usage(`${command} needs a selection: ${synopsis(command)}`);
    }
  }
  return request;
}

/**
 * Parse a whole command line: `[options] COMMAND [ARGUMENT...] [options]`, `help [COMMAND]`,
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
