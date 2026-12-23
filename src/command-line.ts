import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { isHarness } from "./coordination-cli.ts";
import type { Request } from "./types.ts";
import { errorMessage } from "./values.ts";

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

/** The folder of the primary checkout that DIRECTORY is in its linked worktree, else DIRECTORY. */
function primaryDirectory(directory: string): string {
  for (let path = directory; ; path = dirname(path)) {
    const git = resolve(path, ".git");
    if (existsSync(git)) {
      // Git writes the file `gitdir: COMMON/worktrees/NAME` in a linked worktree. A submodule has no commondir.
      const gitDir = statSync(git).isFile()
        ? /^gitdir: (.+)$/mu.exec(readFileSync(git, "utf8"))?.[1]
        : undefined;
      const common = gitDir === undefined ? "" : resolve(path, gitDir, "commondir");
      return common && existsSync(common)
        ? resolve(
            dirname(resolve(dirname(common), readFileSync(common, "utf8").trim())),
            relative(path, directory),
          )
        : directory;
    }
    if (path === dirname(path)) {
      return directory;
    }
  }
}

/**
 * The workspace root: --root, then COORDINATION_KIT_ROOT, then the working directory. A directory in a
 * linked worktree means the same folder of the primary checkout.
 */
export function workspaceRoot(
  env: Record<string, string | undefined>,
  request: Pick<Request, "root">,
): string {
  return primaryDirectory(
    realpathSync(request.root ?? (env.COORDINATION_KIT_ROOT || process.cwd())),
  );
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
 * (`required`), `apps`, or the session in a `pane`.
 */
type SelectionMode = "optional" | "required" | "apps" | "pane";

interface CommandSpec {
  selects: SelectionMode;
  options: string[];
  title: string;
  description: string;
  /** Kit code runs it, so the list of commands leaves it out. */
  internal?: true;
}

const options: Record<string, OptionSpec> = {
  pane: {
    type: "string",
    value: "%ID",
    description: "Exact tmux pane ID of the managed Codex frontend.",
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
  crew: {
    type: "string",
    value: "CREW",
    multiple: true,
    description:
      "A crew that the one app of --app is to have, for work with several roles, such as review. " +
      "Can be given more than once. A new app needs at least two; the first is the default.",
  },
  harness: {
    type: "string",
    value: "HARNESS",
    description:
      "Select the sessions of one harness: claude, codex, mistral, pi or pi-roam. In start, " +
      "also create its missing sessions.",
  },
  session: {
    type: "string",
    value: "NAME",
    multiple: true,
    description:
      "Select the session NAME, as coordination-kit crew list prints it. Can be given more than once.",
  },
  all: {
    type: "boolean",
    description: "Select every session.",
  },
  root: {
    type: "string",
    value: "DIR",
    description:
      "The root; else COORDINATION_KIT_ROOT, else the working directory. A linked worktree means " +
      "its repository's primary checkout.",
  },
  format: {
    type: "string",
    value: "text|json",
    description: "Text by default; JSON for programs.",
  },
  help: { type: "boolean", short: "h", description: "Print this help." },
};

/** The options every command line accepts, before or after the command. */
const GLOBAL_OPTIONS = ["root", "format", "help"];

/** The options that select sessions, next to the addresses. */
const SELECTORS = ["session", "harness"];

const commands: Record<string, CommandSpec> = {
  init: {
    selects: "apps",
    options: ["app", "crew"],
    title: "Set up a workspace root, or add an app to it.",
    description:
      "Install the kits that are missing at the root, a primary Git checkout, at the versions " +
      "of this release. Create coordination-kit.json and workspace-kit.json where they do not " +
      "exist, register each app, with the crews of --crew, and run check. Print one report with the changed files " +
      "and the command that starts the sessions. Repeating it changes nothing, and an existing " +
      "setting is kept. It commits nothing and starts no session. The root is --root or the " +
      "working directory: COORDINATION_KIT_ROOT is not read, and a linked worktree is refused.",
  },
  check: {
    selects: "optional",
    options: SELECTORS,
    title: "Check the workspace configuration and kit installs.",
    description:
      "Read-only and configuration only. Validate workspace-kit.json, the kits installed at " +
      "the workspace root and their peer ranges, the crews' working directories and the " +
      "notify addresses, and run coordination-kit check and delivery-kit check. Read no " +
      "runtime state. Print the problems and exit 1 if there are any. A selection " +
      "limits the working directory checks to the crews of those sessions.",
  },
  status: {
    selects: "optional",
    options: SELECTORS,
    title: "Report sessions, crews, wakes and the delivery runner.",
    description:
      "Read-only and runtime only. Report each selected session's tmux pane, conversation " +
      "and group, coordination-kit crew check, the workspace wake pause, each crew's " +
      "pending questions and unread messages, and delivery-kit status for " +
      "the runner. The problems that it lists do not change the exit code, and a source that " +
      "could not be read makes it 1. Without a selection, report every session. The text gives " +
      "each session's state, pane and whether it is the lead. Its conversation, group and " +
      "working directory, and each delivery app, need --format json.",
  },
  pick: {
    selects: "optional",
    options: SELECTORS,
    title: "Switch to an existing workspace session in tmux.",
    description:
      "From an attached tmux terminal, choose a verified live session. The crew of a " +
      "single-crew app appears under the workspace and the others under their app. Without " +
      "a selection, show every session, including those with no selectable pane. Press " +
      "Enter without a number to cancel. The picker does not start or change any session.",
  },
  "instructions write": {
    selects: "optional",
    options: SELECTORS,
    title: "Write the startup instructions of each session.",
    description:
      "Write each selected session's startup instructions, by default every one's, under the " +
      "state directory. The text gives each file's path. Its hash needs --format json.",
  },
  "instructions send": {
    selects: "required",
    options: [...SELECTORS, "all"],
    title: "Write the startup instructions and send them.",
    description:
      "Write the startup instructions as instructions write does, and send them to each " +
      "selected live session. Exits 1 when a session did not get them.",
  },
  start: {
    selects: "optional",
    options: [...SELECTORS, "count", "trust"],
    title: "Start the sessions of each crew.",
    description:
      "In each selected crew, by default every crew, launch the sessions that do not run and resume " +
      "their conversations, each on its own harness. With --harness, take only the sessions " +
      "of that harness, and create sessions until each crew has --count of it. Running " +
      "sessions are left alone, so repeating it changes nothing. It is also the recovery " +
      "after a crash. Each launched session gets its startup instructions. A directory that " +
      "a harness does not trust yet needs the user's agreement: --trust, or their answer at " +
      "a terminal. Wakes resume once every selected session is live. Without a selection, also " +
      "start the workspace's Delivery Kit runner if this workspace manages it.",
  },
  restart: {
    selects: "required",
    options: [...SELECTORS, "all", "now"],
    title: "Stop sessions and start them again.",
    description:
      "Stop the selected sessions as stop does, then start the same sessions as start does. " +
      "Use it to apply a new kit version or changed settings. Their conversations continue. " +
      "When the selection includes the session that runs it, the restart happens after that " +
      "session's turn. --all also restarts the workspace's Delivery Kit runner if this " +
      "workspace manages it.",
  },
  stop: {
    selects: "required",
    options: [...SELECTORS, "all", "now"],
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
    options: [...SELECTORS, "all", "when-idle"],
    title: "Put live sessions under their group in the native app.",
    description:
      "Correct the group of each selected live Claude or Codex session without a launch, stop " +
      "or restart, and print one report. A session whose group is verified is left alone. " +
      "A session that is busy, holds a draft, shows a dialog, has a pending question or cannot " +
      "be verified is skipped. The session that runs the command is regrouped once it is idle. " +
      "Exits 1 when a session is skipped or fails.",
  },
  rebind: {
    selects: "pane",
    options: ["pane"],
    title: "Observe an exact managed Codex pane after a native thread change.",
    description:
      "Reconcile the pane with Coordination Kit when Codex starts an unnamed thread, " +
      "and refresh its verified short thread ID. Installed as a pane-local title event handler.",
    internal: true,
  },
};

const ADDRESS =
  "A crew address, as coordination-kit crew list prints it. APP alone means every crew of the app.";

/** What a command line asks for: help, the version or a command. */
type Invocation =
  | { kind: "help"; command: string | undefined }
  | { kind: "version"; json: boolean }
  | { kind: "command"; request: Request };

function spec(command: string): CommandSpec {
  const found = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (found === undefined) {
    throw new UsageError(`unknown command "${command}"`);
  }
  return found;
}

function synopsis(command: string): string {
  if (command === "help") {
    return "help [COMMAND]";
  }
  const sessions = "[ADDRESS...] [--session NAME]... [--harness HARNESS]";
  const selection = {
    pane: "--pane %ID",
    apps: "--app PATH [--app PATH]... [--crew CREW]...",
    optional: sessions,
    required: `${sessions}|--all`,
  }[spec(command).selects];
  return `${command} ${selection}`;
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

/** The command words that take a verb, each with its commands. */
const nouns = Map.groupBy(
  Object.keys(commands).filter((name) => name.includes(" ")),
  (name) => name.split(" ")[0] as string,
);

const commandLine = (name: string) => `  ${name.padEnd(23)} ${spec(name).title}`;

const HELP_TITLE = "Show the help of COMMAND, or this help.";

/** The top-level help, or the help of COMMAND, which may be `help`. */
export function helpText(command?: string): string {
  if (command === undefined) {
    return [
      "usage: workspace-kit COMMAND [ADDRESS...] [options]",
      "",
      "Commands:",
      ...Object.keys(commands)
        .filter((name) => !spec(name).internal)
        .map(commandLine),
      `  ${"help".padEnd(23)} ${HELP_TITLE}`,
      "",
      "Options, accepted before or after COMMAND:",
      ...GLOBAL_OPTIONS.map(optionLine),
      flagLine("--version", "The version; with --format json, {schema, version, distSha256}."),
      "",
      "Run workspace-kit help COMMAND or workspace-kit COMMAND --help for its options.",
    ].join("\n");
  }
  if (command === "help") {
    return [
      "usage: workspace-kit help [COMMAND]",
      "",
      wrap("Show the help of COMMAND, as COMMAND --help does, or the top-level help.", 0),
      "",
      "Options:",
      ...GLOBAL_OPTIONS.map(optionLine),
    ].join("\n");
  }
  const verbs = nouns.get(command);
  if (verbs) {
    return [
      `usage: workspace-kit ${command} VERB [options]`,
      "",
      "Commands:",
      ...verbs.map(commandLine),
      "",
      `Run workspace-kit help ${command} VERB for its options.`,
    ].join("\n");
  }
  const { description, options: names, selects } = spec(command);
  return [
    `usage: workspace-kit ${synopsis(command)} [options]`,
    "",
    wrap(description, 0),
    "",
    ...(selects === "optional" || selects === "required"
      ? ["Arguments:", wrap(ADDRESS, 13, "  ADDRESS   "), ""]
      : []),
    "Options:",
    ...[...names, ...GLOBAL_OPTIONS].map(optionLine),
  ].join("\n");
}

/**
 * Find the words and `--version` before `--`, skipping the value of each option that takes one. `words`
 * has their indexes.
 */
function scan(argv: string[]): { words: number[]; version: number } {
  const words: number[] = [];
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
    } else if (!arg.startsWith("-")) {
      words.push(index);
    }
  }
  return { words, version };
}

type ParsedValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

/**
 * Parse ARGS against the options NAMES. An unknown option and a --format other than text or json are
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
      throw usage(`unknown option ${option}`);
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
    const message = errorMessage(error);
    const valueless = /^Option '.*?(--[\w-]+)\b.*argument (?:missing|is ambiguous)/.exec(message);
    throw usage(valueless ? `${valueless[1]} needs a value` : (message.split(". ")[0] ?? ""));
  }
  const { format } = parsed.values;
  if (format !== undefined && format !== "json" && format !== "text") {
    throw usage("--format must be text or json");
  }
  return parsed;
}

const text = (value: ParsedValues[string]) => (typeof value === "string" ? value : undefined);
const list = (value: ParsedValues[string]) => [
  ...new Set(Array.isArray(value) ? value.map(String) : []),
];

/** Parse the arguments of COMMAND, which may come before or after it. */
function parseRequest(command: string, args: string[]): Request {
  const { options: names, selects } = spec(command);
  const usage = (problem: string) => new UsageError(problem, command);
  const { positionals, values } = parseOptions(command, [...names, ...GLOBAL_OPTIONS], args);
  const given = [...new Set(positionals)];
  const sessions = list(values.session);
  const [count = "1", harness, pane] = [values.count, values.harness, values.pane].map(text);
  const all = values.all === true;
  if (harness !== undefined && !isHarness(harness)) {
    throw usage("--harness must be claude, codex, mistral, pi or pi-roam");
  }
  if (!/^[1-9]\d?$/.test(count)) {
    throw usage("--count must be a whole number from 1 to 99");
  }
  const request: Request = {
    command,
    help: values.help === true,
    addresses: given,
    names: sessions,
    all,
    root: text(values.root),
    format: values.format === "json" ? "json" : "text",
    now: values.now === true,
    whenIdle: values["when-idle"] === true,
    count: Number(count),
    trust: list(values.trust),
    apps: list(values.app),
    crews: [...new Set(list(values.crew))],
    ...(harness === undefined ? {} : { harness }),
    ...(pane === undefined ? {} : { pane }),
  };
  if (request.help) {
    return request;
  }
  if (selects === "pane" && (!/^%\d+$/.test(pane ?? "") || given.length)) {
    throw usage("--pane %ID is required, without another argument");
  }
  if (selects === "apps" && (!request.apps.length || given.length)) {
    throw usage("--app PATH is required, without another argument");
  }
  if (request.crews.length && request.apps.length !== 1) {
    throw usage("--crew needs exactly one --app");
  }
  const crew = request.crews.find((name) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name));
  if (crew !== undefined) {
    throw usage(`--crew ${crew}: a name has lowercase letters, digits, "-" and "_", at most 64`);
  }
  if (values.count !== undefined && harness === undefined) {
    throw usage("--count needs --harness");
  }
  if (command === "start" && sessions.length && harness !== undefined) {
    throw usage("--harness creates sessions in a crew, so it cannot be combined with --session");
  }
  const selected = given.length > 0 || sessions.length > 0 || harness !== undefined;
  if (selected && all) {
    throw usage("--all cannot be combined with ADDRESS, --session or --harness");
  }
  if (selects === "required" && !selected && !all) {
    throw usage("ADDRESS, --session, --harness or --all is required");
  }
  return request;
}

/**
 * Parse a whole command line: `[options] COMMAND [ADDRESS...] [options]`, `help [COMMAND]`,
 * `--version` or `--help`. The options --root, --format and --help may come before or after
 * COMMAND, which is one word, or a noun and its verb. No arguments ask for the top-level help.
 */
export function parseCommandLine(argv: string[]): Invocation {
  if (!argv.length) {
    return { kind: "help", command: undefined };
  }
  const { version, words } = scan(argv);
  if (version !== -1) {
    const { positionals, values } = parseOptions(
      undefined,
      GLOBAL_OPTIONS,
      argv.toSpliced(version, 1),
    );
    if (positionals.length) {
      throw new UsageError("--version takes no argument");
    }
    return { kind: "version", json: values.format === "json" };
  }
  const [at = -1, verbAt = -1] = words;
  let command = at === -1 ? undefined : (argv[at] as string);
  let args = at === -1 ? argv : argv.toSpliced(at, 1);
  if (command !== undefined && nouns.has(command)) {
    const noun = command;
    if (verbAt === -1) {
      if (parseOptions(noun, GLOBAL_OPTIONS, args).values.help === true) {
        return { kind: "help", command: noun };
      }
      throw new UsageError("VERB is required", noun);
    }
    command = `${noun} ${argv[verbAt]}`;
    args = argv.toSpliced(verbAt, 1).toSpliced(at, 1);
  }
  if (command === undefined || command === "help") {
    const { positionals, values } = parseOptions(command, GLOBAL_OPTIONS, args);
    if (command === undefined) {
      // Arguments after -- are never a command.
      if (values.help !== true || positionals.length) {
        throw new UsageError("COMMAND is required");
      }
      return { kind: "help", command: undefined };
    }
    if (values.help === true) {
      return { kind: "help", command: "help" };
    }
    const topic = positionals.length ? positionals.join(" ") : undefined;
    if (topic !== undefined && topic !== "help" && !nouns.has(topic)) {
      spec(topic);
    }
    return { kind: "help", command: topic };
  }
  const request = parseRequest(command, args);
  return request.help ? { kind: "help", command } : { kind: "command", request };
}
