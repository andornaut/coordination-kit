// The dispatcher reads the global options anywhere before `--`, then matches the longest command
// path first.

import { errorMessage, fail, Usage, usage } from "./commands/args.ts";
import { check } from "./commands/check.ts";
import { graphShow, graphWhy } from "./commands/graph.ts";
import { channel } from "./commands/harness/channel.ts";
import { init } from "./commands/project/init.ts";
import { install } from "./commands/project/toolInstall.ts";
import { rename } from "./commands/rename.ts";
import { roleCheckCommand } from "./commands/roleCheck.ts";
import { roleListCommand, wakePause, wakeResume } from "./commands/roleList.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { historyPrune } from "./commands/store/historyPrune.ts";
import { storeRebuildCommand } from "./commands/store/maintenance.ts";
import {
  inbox,
  msgClose,
  msgHistory,
  msgPeek,
  msgSend,
  msgTransfer,
} from "./commands/store/messages.ts";
import {
  holdList,
  holdRelease,
  holdSet,
  questionAnswer,
  questionCancel,
  questionLink,
  questionList,
  questionOpen,
} from "./commands/store/questions.ts";
import {
  handoffCancel,
  handoffComplete,
  handoffOpen,
  handoffReady,
  handoffSend,
  handoffShow,
  join,
} from "./commands/store/session.ts";
import {
  workAiReview,
  workBlock,
  workCancel,
  workCommit,
  workFile,
  workHistory,
  workList,
  workMerge,
  workPr,
  workPropose,
  workReady,
  workReplaceDependency,
  workShow,
  workStart,
  workUnblock,
  workVerify,
} from "./commands/work.ts";
import { workCompact, workSync } from "./commands/workJournal.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io, type OutputFormat } from "./core/cli/io.ts";
import type { CommandSpec } from "./core/cli/usage.ts";
import { cliIdentity, VERSION } from "./core/cli/version.ts";
const COMMANDS: readonly Command[] = Object.keys(SPECS) as Command[];
const PATHS = COMMANDS.map((command) => ({ command, words: command.split(" ") })).sort(
  (a, b) => b.words.length - a.words.length,
);
function describeCommand(command: Command): string[] {
  return [...synopsis(command).map((line) => `  ${line}`), `      ${SPECS[command].summary}`];
}

const GLOBAL_HELP = [
  "Global options, anywhere before --:",
  "  --root DIR          The root; else COORDINATION_KIT_ROOT, else the working directory.",
  "  --format json|text  JSON by default; text for people where a command prints it.",
  "  -h, --help          The help of the command or topic the other words name.",
  "  --version [--json]  The version, or {schema, version, distSha256}.",
].join("\n");

function topicHelp(words: readonly string[]): string | undefined {
  const found = commandOf(words);
  if (found !== undefined && found.rest.length === 0) {
    const { command } = found;
    const children = COMMANDS.filter((name) => name.startsWith(`${command} `));
    return [
      commandUsage(command),
      "",
      SPECS[command].summary,
      "",
      GLOBAL_HELP,
      ...children.flatMap(describeCommand),
      "",
    ].join("\n");
  }
  if (words.length === 0 || words.some((word) => !word || word.includes(" "))) {
    return undefined;
  }
  const topic = words.join(" ");
  const commands = COMMANDS.filter((name) => name.startsWith(`${topic} `));
  if (commands.length === 0) {
    return undefined;
  }
  return [
    `usage: coordination-kit [GLOBAL] ${topic} VERB [options]`,
    "",
    ...commands.flatMap(describeCommand),
    "",
    `Run coordination-kit ${topic} VERB --help for its syntax and the global options.`,
    "",
  ].join("\n");
}

const USAGE = [
  "usage: coordination-kit [GLOBAL] COMMAND [options]",
  "",
  "Examples:",
  "  coordination-kit init               Set up this Git repository as an app",
  "  coordination-kit join ADDRESS       Bind this agent session to its role",
  "  coordination-kit work list          List work items and their milestones",
  "  coordination-kit check              Validate work files and documentation",
  "  coordination-kit msg peek           Read open messages without recording delivery",
  "  coordination-kit status             Show what needs attention",
  "",
  "Topics:",
  "  Setup               init, install, rename",
  "  Work                work, check, status, graph",
  "  Coordination        msg, question, hold",
  "  Sessions            join, handoff, role, wake",
  "  Maintenance         store",
  "",
  "Use help TOPIC for a topic's verbs or help TOPIC VERB for one command's syntax.",
  "Try coordination-kit help work or coordination-kit help work list.",
  "",
  GLOBAL_HELP,
  "",
].join("\n");
const HANDLERS: Readonly<Record<Command, Handler>> = {
  check,
  "graph show": graphShow,
  "graph why": graphWhy,
  "handoff cancel": handoffCancel,
  "handoff complete": handoffComplete,
  "handoff open": handoffOpen,
  "handoff ready": handoffReady,
  "handoff send": handoffSend,
  "handoff show": handoffShow,
  "hold list": holdList,
  "hold release": holdRelease,
  "hold set": holdSet,
  init,
  install,
  join,
  "msg close": msgClose,
  "msg history": msgHistory,
  "msg inbox": inbox,
  "msg peek": msgPeek,
  "msg send": msgSend,
  "msg transfer": msgTransfer,
  "question answer": questionAnswer,
  "question cancel": questionCancel,
  "question link": questionLink,
  "question list": questionList,
  "question open": questionOpen,
  rename,
  "role check": roleCheckCommand,
  "role list": roleListCommand,
  status,
  "store prune": historyPrune,
  "store rebuild": storeRebuildCommand,
  "wake channel": channel,
  "wake pause": wakePause,
  "wake resume": wakeResume,
  "work ai-review": workAiReview,
  "work block": workBlock,
  "work cancel": workCancel,
  "work commit": workCommit,
  "work compact": workCompact,
  "work file": workFile,
  "work history": workHistory,
  "work list": workList,
  "work merge": workMerge,
  "work pr": workPr,
  "work propose": workPropose,
  "work ready": workReady,
  "work replace-dependency": workReplaceDependency,
  "work show": workShow,
  "work start": workStart,
  "work sync": workSync,
  "work unblock": workUnblock,
  "work verify": workVerify,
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

/** Remove the global value options and `--version` from `args`. */
function extractGlobals(args: string[]): Globals {
  const root = extractValue(args, "root");
  const format = extractValue(args, "format");
  if (format !== undefined && format !== "json" && format !== "text") {
    throw new Usage("--format must be json or text");
  }
  return { format, root, version: extractFlag(args, "version") };
}

/** The root: `--root`, then a nonempty COORDINATION_KIT_ROOT, then the working directory. */
function resolveRoot(io: Io, root: string | undefined): string {
  return root ?? (io.env.COORDINATION_KIT_ROOT || io.cwd);
}

function commandOf(args: readonly string[]) {
  const match = PATHS.find(({ words }) => words.every((word, index) => args[index] === word));
  return match === undefined
    ? undefined
    : { command: match.command, rest: args.slice(match.words.length) };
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
  return usage(io, topic, {}, new Usage(`unknown command ${JSON.stringify(word)}`));
}

/** Help for the command or topic the words before `--` name, when `--help` or `-h` is among them. */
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
  io.out(known.length === 0 ? USAGE : topicHelp(known)!);
  return EXIT_OK;
}

/**
 * `--version`, with `--json` or `--format json` for `{schema, version, distSha256}`. Like `--help`,
 * it ignores the command words around it once they name a command or topic; any other option is a
 * usage error.
 */
function printVersion(io: Io, args: readonly string[], format: OutputFormat | undefined): number {
  const words = args.filter((token) => !token.startsWith("-"));
  if (commandOf(words) === undefined && knownPrefix(words).length < words.length) {
    return unknownCommand(io, words)!;
  }
  const options = args.filter((token) => token.startsWith("-"));
  const json = options.length === 1 && options[0] === "--json";
  if (options.length > 0 && !json) {
    return usage(io, null, {}, new Usage("--version takes only --json"));
  }
  if (!json && format !== "json") {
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

export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let globals;
  try {
    globals = extractGlobals(args);
  } catch (error) {
    return usage(io, null, {}, error);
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
    const topic = topicHelp(args.slice(1));
    if (topic !== undefined) {
      io.out(topic);
      return EXIT_OK;
    }
    return (
      unknownCommand(io, args.slice(1)) ?? usage(io, null, {}, new Usage("help takes only words"))
    );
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
          : "unknown option";
    return usage(io, topic === "" ? null : topic, {}, new Usage(problem));
  }
  const { options, text } = SPECS[found.command] as CommandSpec;
  if (format === "text" && text !== true) {
    return usage(io, found.command, {}, new Usage("--format text is not available here"));
  }
  try {
    return await HANDLERS[found.command](
      { ...io, format: format ?? "json" },
      resolveRoot(io, root),
      found.rest,
    );
  } catch (error) {
    return fail(io, error, (error) => usage(io, found.command, options, error));
  }
}
