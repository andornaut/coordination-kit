// The dispatcher reads the global options anywhere before `--`, then matches the longest command
// path first.

import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { predatesCommand, usesCommand } from "../extensions/pi-roam/root.ts";
import { fail, optionName, Usage, usage } from "./commands/args.ts";
import { check } from "./commands/check.ts";
import { type Found, ruleOf, workspaceFor } from "./commands/commandWorkspace.ts";
import { completionBash, completionSuggest, typedRoot } from "./commands/completion.ts";
import { everyWorkspace } from "./commands/everyWorkspace.ts";
import { wakeNext } from "./commands/harness/next.ts";
import { harnessExtension } from "./commands/harness/pi.ts";
import { instructionsList, instructionsShow } from "./commands/instructions.ts";
import { sessionCommands } from "./commands/launch/sessions.ts";
import { projectRemove } from "./commands/remove.ts";
import { projectRename, roleRename } from "./commands/rename.ts";
import { roleAdd } from "./commands/roleAdd.ts";
import { roleRemove } from "./commands/roleRemove.ts";
import { serviceRun, serviceShow, serviceUnit } from "./commands/service.ts";
import { sessionListCommand } from "./commands/sessionList.ts";
import { init } from "./commands/setup/init.ts";
import { releaseArchive } from "./commands/setup/pin.ts";
import { projectAdd } from "./commands/setup/projectAdd.ts";
import {
  type Command,
  commandOf,
  COMMANDS,
  NOT_BY_HAND,
  notesOf,
  SPECS,
  synopsis,
  WORKSPACE_OPTION,
} from "./commands/spec.ts";
import { statusCommand } from "./commands/status.ts";
import { storePruneCommand, storeVerifyCommand } from "./commands/store/maintenance.ts";
import { closeCommand, msgHistory, msgList, msgSend, msgShow } from "./commands/store/messages.ts";
import {
  questionAnswer,
  questionCancel,
  questionList,
  questionOpen,
} from "./commands/store/questions.ts";
import { removeCommand, sessionJoin, sessionLead } from "./commands/store/session.ts";
import { summaryClose, summaryStart } from "./commands/summary.ts";
import { wakePause, wakeResume } from "./commands/wake.ts";
import {
  workBlock,
  workClose,
  workDrop,
  workHistory,
  workList,
  workNew,
  workReview,
  workShow,
  workTake,
  workUnblock,
} from "./commands/work.ts";
import { workSync } from "./commands/workJournal.ts";
import { workspaceMove } from "./commands/workspaceMove.ts";
import { PACKAGE, userCommand } from "./core/cli/installed.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io, type OutputFormat } from "./core/cli/io.ts";
import { currentWorkspace, initRoot } from "./core/cli/root.ts";
import { textOf } from "./core/cli/text.ts";
import { folded, foldedUsage } from "./core/cli/usage.ts";
import { cliIdentity, INTERFACE, olderVersion, VERSION } from "./core/cli/version.ts";
import { rememberWorkspace } from "./core/configuration/findWorkspace.ts";
import { errorMessage } from "./core/errors.ts";
import { readJsonIfExists, realpathIfExists } from "./core/files/durable.ts";
import { isRecord } from "./core/validate.ts";
const BINARY = "coordination-kit";

const GLOBAL_HELP = [
  "Global options, anywhere before --:",
  `  ${`--${WORKSPACE_OPTION} DIR`.padEnd(20)}The workspace; else COORDINATION_KIT_WORKSPACE, else that of the working`,
  "                      directory, or of what the command names. Needed only for another workspace.",
  "                      A linked worktree means the primary checkout.",
  "  --format text|json  Text by default; JSON for programs. No effect on wake next, completion,",
  "                      harness extension and service unit, which print one format.",
  "  -h, --help          The help of the command or topic the other words name.",
  "  --version           The version; with --format json, {schema, version, interface, distSha256}.",
].join("\n");

/** The commands of TOPIC, without those that nobody types unless it has no others. */
function commandsOf(topic: string): readonly Command[] {
  const all = COMMANDS.filter((name) => name.startsWith(`${topic} `));
  const typed = all.filter((name) => !NOT_BY_HAND.includes(name));
  return typed.length === 0 ? all : typed;
}

const verbsOf = (topic: string): string =>
  commandsOf(topic)
    .map((name) => name.slice(topic.length + 1))
    .join(", ");

const commandHelp = (command: Command): string[] => [
  ...synopsis(command).flatMap((line, index) =>
    foldedUsage(`${index === 0 ? "usage:" : "      "} ${BINARY} ${line}`, " ".repeat(11)),
  ),
  "",
  SPECS[command].summary,
  "",
  ...notesOf(command).flatMap((note) => folded(`  ${note}`, "    ")),
  ...(notesOf(command).length === 0 ? [] : [""]),
  `Global options, such as --${WORKSPACE_OPTION} and --format: run ${BINARY} help.`,
];

/** The help of a command or of a topic; undefined for other words. */
function helpOf(words: readonly string[]): string | undefined {
  const found = commandOf(words);
  if (found !== undefined && found.rest.length === 0) {
    return textOf(commandHelp(found.command));
  }
  const topic = words.join(" ");
  const commands = commandsOf(topic);
  return commands.length === 0
    ? undefined
    : textOf([
        `usage: ${BINARY} [GLOBAL] ${topic} VERB [options]`,
        "",
        ...commands.flatMap((command) => [
          ...synopsis(command).flatMap((line) => foldedUsage(`  ${line}`, "    ")),
          `      ${SPECS[command].summary}`,
        ]),
        "",
        `Run ${BINARY} ${topic} VERB --help for details.`,
      ]);
}

/** The first words of the commands that a person types, and the verbs of each topic among them. */
const TOPICS = [
  ...new Set(
    COMMANDS.filter((name) => !NOT_BY_HAND.includes(name)).map((name) => name.split(" ")[0]!),
  ),
];

const USAGE = textOf([
  `usage: ${BINARY} [GLOBAL] COMMAND [options]`,
  "",
  "Coordination Kit connects the agent sessions on this machine: they exchange messages, share work",
  "and run in tmux or on a Pi Roam server.",
  "",
  "Examples:",
  "  coordination-kit init               Make this repository a workspace, or refresh and",
  "                                      upgrade it",
  "  coordination-kit session join ADDRESS",
  "                                      Join this agent session to a role",
  "  coordination-kit session start      Start the roles' agent sessions in tmux",
  "  coordination-kit work list          List work items and their milestones",
  "  coordination-kit check              Validate work files, role instructions and remotes",
  "  coordination-kit msg list --peek    Read open messages without recording delivery",
  "  coordination-kit status             Show what needs attention, runs and is in progress",
  "  coordination-kit instructions show use",
  "                                      Tell an agent without a role how to use the kit",
  "",
  "Commands:",
  `  ${TOPICS.filter((topic) => verbsOf(topic) === "").join(", ")}`,
  ...TOPICS.filter((topic) => verbsOf(topic) !== "").map(
    (topic) => `  ${topic.padEnd(14)}${verbsOf(topic)}`,
  ),
  "",
  "Run by harnesses and the shell, not by hand:",
  `  ${NOT_BY_HAND.join(", ")}`,
  "",
  "Use help TOPIC for a topic's commands, or help TOPIC VERB for the details of one.",
  "",
  GLOBAL_HELP,
]);
const {
  sessionInstruct,
  sessionObserve,
  sessionRegroup,
  sessionRestart,
  sessionStart,
  sessionStop,
} = sessionCommands();
const HANDLERS: Readonly<Record<Command, Handler>> = {
  check,
  "completion bash": completionBash,
  "completion suggest": completionSuggest,
  "harness extension": harnessExtension,
  init,
  "instructions list": instructionsList,
  "instructions show": instructionsShow,
  "msg close": closeCommand(),
  "msg history": msgHistory,
  "msg list": msgList,
  "msg send": msgSend,
  "msg show": msgShow,
  "project add": projectAdd,
  "project remove": projectRemove,
  "project rename": projectRename,
  "question answer": questionAnswer,
  "question cancel": questionCancel,
  "question list": questionList,
  "question open": questionOpen,
  "role add": roleAdd,
  "role remove": roleRemove,
  "role rename": roleRename,
  "service run": serviceRun,
  "service show": serviceShow,
  "service unit": serviceUnit,
  "session instruct": sessionInstruct,
  "session join": sessionJoin,
  "session lead": sessionLead,
  "session list": sessionListCommand,
  "session observe": sessionObserve,
  "session regroup": sessionRegroup,
  "session remove": removeCommand(),
  "session restart": sessionRestart,
  "session start": sessionStart,
  "session stop": sessionStop,
  status: statusCommand(),
  "store prune": storePruneCommand,
  "store verify": storeVerifyCommand,
  "summary close": summaryClose,
  "summary start": summaryStart,
  "wake next": wakeNext,
  "wake pause": wakePause,
  "wake resume": wakeResume,

  "work block": workBlock,
  "work close": workClose,
  "work drop": workDrop,
  "work history": workHistory,
  "work list": workList,
  "work new": workNew,
  "work review": workReview,
  "work show": workShow,
  "work sync": workSync,
  "work take": workTake,
  "work unblock": workUnblock,
  "workspace move": workspaceMove,
};
/**
 * Remove `--NAME VALUE` or `--NAME=VALUE` anywhere before the terminator and return VALUE. Each
 * global option is given at most once.
 */
function extractValue(args: string[], name: string): string | undefined {
  let found: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    if (token !== `--${name}` && !token.startsWith(`--${name}=`)) {
      continue;
    }
    if (found !== undefined) {
      throw new Usage(`--${name} is given more than once`);
    }
    const separate = token === `--${name}`;
    const value = separate ? args[at + 1] : token.slice(`--${name}=`.length);
    if (!value || (separate && value.startsWith("--"))) {
      throw new Usage(`--${name} needs a value`);
    }
    found = value;
    args.splice(at, separate ? 2 : 1);
    at--;
  }
  return found;
}

/** Remove a boolean flag anywhere before the terminator and say whether it was there. */
function extractFlag(args: string[], name: string): boolean {
  const end = args.indexOf("--");
  const at = args.indexOf(`--${name}`);
  if (at < 0 || (end >= 0 && at > end)) {
    return false;
  }
  args.splice(at, 1);
  if (extractFlag(args, name)) {
    throw new Usage(`--${name} is given more than once`);
  }
  return true;
}

interface Globals {
  readonly root: string | undefined;
  readonly format: OutputFormat | undefined;
  readonly version: boolean;
}

/**
 * Remove the global value options and `--version` from `args`. The root of `completion suggest` is
 * also one among the words that it completes.
 */
function extractGlobals(args: string[]): Globals {
  const root = extractValue(args, WORKSPACE_OPTION);
  const format = extractValue(args, "format");
  if (format !== undefined && format !== "json" && format !== "text") {
    throw new Usage("--format must be text or json");
  }
  return { format, root: root ?? typedRoot(args), version: extractFlag(args, "version") };
}

/**
 * The workspace of the command that `args` hold. `init` takes the folder as given, and refuses a linked
 * worktree or a project's checkout.
 */
function findWorkspace(
  { cwd, env, found: known }: Pick<Io, "cwd" | "env" | "found">,
  root: string | undefined,
  args: readonly string[],
): Found {
  const found = commandOf(args);
  const given = root ?? (env.COORDINATION_KIT_WORKSPACE || undefined);
  if (found?.command === "init") {
    return { root: resolve(cwd, given ?? ".") };
  }
  if (known !== undefined) {
    return known;
  }
  const place = currentWorkspace({ cwd, env }, root);
  if (place.root !== null && (found === undefined || given !== undefined)) {
    return { root: place.root };
  }
  // Without a command there is only help or the version to print.
  return workspaceFor(env, place, found?.command ?? "instructions list", found?.rest ?? []);
}

/** The leading words of `words` that start some command: a command, a topic or nothing. */
function knownPrefix(words: readonly string[]): string[] {
  const prefix: string[] = [];
  for (const word of words) {
    const next = [...prefix, word].join(" ");
    if (!COMMANDS.some((name) => name === next || name.startsWith(`${next} `))) {
      break;
    }
    prefix.push(word);
  }
  return prefix;
}

/** A first word, or a word after a topic, that names no command: usage, naming the word. */
function unknownCommand(io: Io, words: readonly string[]): number | undefined {
  if (commandOf(words) !== undefined) {
    return undefined;
  }
  const known = knownPrefix(words);
  const word = words[known.length];
  if (word === undefined || word.startsWith("-")) {
    return undefined;
  }
  // The hint names the help of the topic the word follows, or the top-level help.
  const topic = known.length === 0 ? null : known.join(" ");
  const verbs = topic === null ? "" : `; ${topic} takes ${verbsOf(topic)}`;
  return usage(io, topic, new Usage(`unknown command ${JSON.stringify(word)}${verbs}`));
}

/**
 * Help for the command or topic the words before `--` name, when `--help` or `-h` is among them.
 */
function helpAnywhere(io: Io, args: readonly string[]): number | undefined {
  const end = args.indexOf("--");
  const scanned = end < 0 ? args : args.slice(0, end);
  if (!scanned.some((token) => token === "--help" || token === "-h")) {
    return undefined;
  }
  // Option values stay among the words; they follow the command words, which select the help.
  const words = scanned.filter((token) => !token.startsWith("-"));
  const found = commandOf(words);
  const known = found === undefined ? knownPrefix(words) : found.command.split(" ");
  if (found === undefined && known.length < words.length) {
    return unknownCommand(io, words);
  }
  io.out(known.length === 0 ? USAGE : helpOf(known)!);
  return EXIT_OK;
}

/**
 * `--version`, with `--format json` for `{schema, version, interface, distSha256}`. Like `--help`,
 * it ignores the command words around it once they name a command or topic; any other option is a
 * usage error.
 */
function printVersion(io: Io, args: readonly string[], format: OutputFormat | undefined): number {
  const words = args.filter((token) => !token.startsWith("-"));
  if (commandOf(words) === undefined && knownPrefix(words).length < words.length) {
    return unknownCommand(io, words)!;
  }
  if (args.some((token) => token.startsWith("-"))) {
    return usage(io, null, new Usage("--version takes only --format"));
  }
  if (format !== "json") {
    io.out(`${VERSION}\n`);
    return EXIT_OK;
  }
  try {
    const { distSha256, version } = cliIdentity(io.entry);
    io.out(
      `${JSON.stringify(
        Object.fromEntries([
          ["schema", 1],
          ["version", version],
          ["interface", INTERFACE],
          ["distSha256", distSha256],
        ]),
      )}\n`,
    );
    return EXIT_OK;
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}

/**
 * The commands that belong to no workspace: the user's service, the text that sets one up, and
 * completion, since a Tab may run no code of the folder it is pressed in.
 */
const ROOTLESS = /^(?:service\b|instructions show setup$|completion\b)/u;

/** The copy that a workspace pins or uses, and that workspace. */
export interface Handover {
  /** The real path of its `dist/cli.js`. */
  readonly pinned: string;
  readonly root: string;
  /** Whether no known workspace has what the command names. */
  readonly nowhere?: boolean;
}

interface Copy {
  /** The real path of its `dist/cli.js`. */
  readonly cli: string;
  /** Null when its package.json names none. */
  readonly version: string | null;
}

/**
 * The copy in the `node_modules` of `root`, or undefined without one. Broken package metadata and a missing
 * CLI throw a fixed error.
 */
function pinnedCopy(root: string): Copy | undefined {
  const directory = join(root, "node_modules", PACKAGE);
  // Only an absent package directory may use the calling copy.
  try {
    if (lstatSync(directory, { throwIfNoEntry: false }) === undefined) {
      return undefined;
    }
  } catch {
    throw new Error("the pinned package is unreadable: reinstall the pinned package");
  }
  let metadata: unknown;
  try {
    metadata = readJsonIfExists(join(directory, "package.json"));
  } catch {
    throw new Error(
      "the pinned package.json is missing, broken or unreadable: reinstall the pinned package",
    );
  }
  if (
    metadata === undefined ||
    !isRecord(metadata) ||
    (metadata.version !== undefined && typeof metadata.version !== "string")
  ) {
    throw new Error(
      "the pinned package.json is missing, broken or unreadable: reinstall the pinned package",
    );
  }
  const version = typeof metadata.version === "string" ? metadata.version : null;
  try {
    return { cli: realpathSync(join(directory, "dist/cli.js")), version };
  } catch {
    throw new Error(
      "the pinned dist/cli.js is missing or unreadable: reinstall the pinned package",
    );
  }
}

/**
 * The copy of the user's `coordination-kit` command, for a workspace that uses it. Its absence, one that does
 * not know such a workspace, and a call of `init` by a newer copy, which cannot upgrade it, throw an error that
 * says how to install it.
 */
function commandCopy(path: string | undefined, isInit: boolean): Copy {
  const install = `npm install --global --ignore-scripts ${releaseArchive(VERSION)}`;
  const command = userCommand(path);
  if (command === undefined) {
    throw new Error(
      `the workspace uses the coordination-kit command, and npm installed none on PATH: run ${install}`,
    );
  }
  const cli = realpathSync(command);
  const metadata = readJsonIfExists(join(dirname(cli), "../package.json"));
  const version =
    isRecord(metadata) && typeof metadata.version === "string" ? metadata.version : null;
  if (predatesCommand(cli) || (isInit && olderVersion(version ?? "", VERSION))) {
    throw new Error(
      `the workspace uses the coordination-kit command, whose version ${version} is older than ` +
        `${VERSION}: run ${install}`,
    );
  }
  return { cli, version };
}

/**
 * The CLI that the root that `argv` names pins in its `node_modules`, or the user's command when it uses
 * that, when it is another copy than `entry`, the one that runs. A pinned copy is the version of the
 * project, so a kit on PATH hands over to it, except for the `init` of a newer one, which upgrades the
 * root. Undefined without one, and for bad options or an unreadable root, which `main` reports. A copy that
 * cannot run throws an error for the entry point to report.
 */
export function pinnedCli(
  { cwd, entry, env }: Pick<Io, "cwd" | "env"> & { readonly entry: string },
  argv: readonly string[],
): Handover | undefined {
  const args = [...argv];
  let root: string | undefined;
  try {
    ({ root } = extractGlobals(args));
  } catch {
    return undefined;
  }
  // One service runs for all workspaces, so none of them supplies it, and an upgrade reads the setup
  // text of the new release.
  if (ROOTLESS.test(args.join(" "))) {
    return undefined;
  }
  let resolved: string;
  let nowhere: boolean;
  try {
    const found = findWorkspace({ cwd, env }, root, args);
    // A folder that is no workspace supplies no code.
    if (found.outside !== undefined) {
      return undefined;
    }
    resolved = args[0] === "init" ? initRoot(env, found.root) : found.root;
    nowhere = found.nowhere === true;
  } catch {
    return undefined;
  }
  const isInit = args[0] === "init";
  const copy = usesCommand(resolved) ? commandCopy(env.PATH, isInit) : pinnedCopy(resolved);
  if (copy === undefined) {
    return undefined;
  }
  const { cli: pinned, version } = copy;
  const upgrades = isInit && olderVersion(version ?? "", VERSION);
  let calling: string;
  try {
    calling = realpathSync(entry);
  } catch {
    throw new Error(
      "the calling dist/cli.js is missing or unreadable: reinstall the calling package",
    );
  }
  return upgrades || pinned === calling
    ? undefined
    : { pinned, root: resolved, ...(nowhere ? { nowhere } : {}) };
}

export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let globals;
  try {
    globals = extractGlobals(args);
  } catch (error) {
    return usage(io, null, error);
  }
  const { format, root } = globals;
  const [word] = args;
  const help = word === "help" ? undefined : helpAnywhere(io, args);
  if (help !== undefined) {
    return help;
  }
  if (globals.version) {
    return printVersion(io, args, format);
  }
  if (word === "help") {
    if (args.length === 1) {
      io.out(USAGE);
      return EXIT_OK;
    }
    const words = args.slice(1);
    const text = helpOf(words);
    if (text !== undefined) {
      io.out(text);
      return EXIT_OK;
    }
    const problem =
      commandOf(words) === undefined ? "help takes only words" : "unexpected argument";
    return unknownCommand(io, words) ?? usage(io, null, new Usage(problem));
  }
  const found = commandOf(args);
  if (found === undefined) {
    const unknown = unknownCommand(io, args);
    if (unknown !== undefined) {
      return unknown;
    }
    // An option before any command word, no command word, or a topic without its verb.
    const topic = knownPrefix(args).join(" ");
    const problem =
      topic !== ""
        ? `${topic} needs a verb`
        : args[0] === undefined
          ? "missing command"
          : `unknown option ${optionName(args[0])}`;
    return usage(io, topic === "" ? null : topic, new Usage(problem));
  }
  const formatted = {
    ...io,
    format: format ?? "text",
    rootGiven: Boolean(root ?? io.env.COORDINATION_KIT_WORKSPACE),
  };
  try {
    const { nowhere = false, outside, root: resolved, several } = findWorkspace(io, root, args);
    if (several !== undefined) {
      return await everyWorkspace(formatted, several, HANDLERS[found.command], found.rest);
    }
    const code = await HANDLERS[found.command](
      {
        ...formatted,
        nowhere,
        ...(outside === undefined ? {} : { outside }),
        ...(outside !== undefined || ruleOf(found.command) === "any"
          ? {}
          : { workspace: realpathIfExists(resolved) ?? resolved }),
      },
      resolved,
      found.rest,
    );
    if (code === EXIT_OK && !ROOTLESS.test(found.command)) {
      rememberWorkspace(resolved);
    }
    return code;
  } catch (error) {
    return fail(formatted, error, found.command);
  }
}
