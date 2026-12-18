// The dispatcher matches the longest command path first.

import { errorMessage, fail, parseOptions, Usage, usage } from "./commands/args.ts";
import { check } from "./commands/check.ts";
import { graphShow, graphWhy } from "./commands/graph.ts";
import { channel } from "./commands/harness/channel.ts";
import { migrate } from "./commands/migrate.ts";
import { init } from "./commands/project/init.ts";
import { install } from "./commands/project/toolInstall.ts";
import { rename } from "./commands/rename.ts";
import { roleCheckCommand } from "./commands/roleCheck.ts";
import { roleListCommand, wakePause, wakeResume, wakeStatus } from "./commands/roleList.ts";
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
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "./core/cli/io.ts";
import type { Options } from "./core/cli/usage.ts";
import { cliIdentity, VERSION } from "./core/cli/version.ts";
const COMMANDS: readonly Command[] = Object.keys(SPECS) as Command[];
const PATHS = COMMANDS.map((command) => ({ command, words: command.split(" ") })).sort(
  (a, b) => b.words.length - a.words.length,
);
const GLOBAL_OPTIONS = {
  "--version": { json: { type: "boolean" }, version: { type: "boolean" } },
  help: {},
} as const;
function describeCommand(command: Command): string[] {
  return [...synopsis(command).map((line) => `  ${line}`), `      ${SPECS[command].summary}`];
}

const ROOT_HELP =
  "--root DIR selects the root, defaulting to COORDINATION_KIT_ROOT, then the working directory.";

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
      ROOT_HELP,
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
    `usage: coordination-kit ${topic} VERB [options] [--root DIR]`,
    "",
    ...commands.flatMap(describeCommand),
    "",
    `Run coordination-kit ${topic} VERB --help for root defaults and syntax.`,
    "",
  ].join("\n");
}

const USAGE = [
  "usage: coordination-kit COMMAND [options] [--root DIR]",
  "",
  "Examples:",
  "  coordination-kit init               Set up this Git repository as a project",
  "  coordination-kit join ADDRESS       Bind this agent session to its role",
  "  coordination-kit work list          List work items and their milestones",
  "  coordination-kit check              Validate work files and documentation",
  "  coordination-kit msg peek           Read open messages without recording delivery",
  "  coordination-kit status             Show workspace progress",
  "",
  "Topics:",
  "  Project setup       init, install, rename, migrate",
  "  Work                work, check, status, graph",
  "  Coordination        msg, question, hold",
  "  Sessions            join, handoff, role, wake",
  "  Maintenance         store",
  "",
  "Use help TOPIC for preferred forms or help TOPIC VERB for syntax and root defaults.",
  "Try coordination-kit help work or coordination-kit help work list.",
  "Use -h or --help after any command. Use --version or --version --json for version details.",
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
  migrate,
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
  "wake status": wakeStatus,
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
/** Remove `--root DIR` or `--root=DIR` anywhere before the terminator and return DIR. */
function extractRoot(args: string[]): string | undefined {
  let root: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    if (token !== "--root" && !token.startsWith("--root=")) {
      continue;
    }
    if (root !== undefined) {
      throw new Usage("--root is given more than once");
    }
    const separate = token === "--root";
    const value = separate ? args[at + 1] : token.slice("--root=".length);
    if (!value || (separate && value.startsWith("--"))) {
      throw new Usage("--root needs a directory");
    }
    root = value;
    args.splice(at, separate ? 2 : 1);
    at--;
  }
  return root;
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
  // The help of the topic the word follows, or the top-level usage.
  const help = known.length === 0 ? USAGE : topicHelp(known)!;
  return usage(io, null, {}, new Usage(`unknown command ${JSON.stringify(word)}`), help);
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

export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let root;
  try {
    root = extractRoot(args);
  } catch (error) {
    return usage(io, null, {}, error);
  }
  const [word] = args;
  const help = word === "help" ? undefined : helpAnywhere(io, args);
  if (help !== undefined) {
    return help;
  }
  if (word === "help" && args.length > 1) {
    const topic = topicHelp(args.slice(1));
    if (topic !== undefined) {
      io.out(topic);
      return EXIT_OK;
    }
    const unknown = unknownCommand(io, args.slice(1));
    if (unknown !== undefined) {
      return unknown;
    }
  }
  if (word === "help" || word === "--version") {
    let json;
    try {
      const options: Options = GLOBAL_OPTIONS[word];
      json = parseOptions(options, word === "help" ? args.slice(1) : args).values.json;
    } catch (error) {
      return usage(io, null, {}, error);
    }
    if (word !== "--version") {
      io.out(USAGE);
      return EXIT_OK;
    }
    if (json !== true) {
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
  const found = commandOf(args);
  if (found === undefined) {
    const unknown = unknownCommand(io, args);
    if (unknown !== undefined) {
      return unknown;
    }
    io.err(topicHelp(args) ?? USAGE);
    return EXIT_USAGE;
  }
  const { options } = SPECS[found.command];
  try {
    return await HANDLERS[found.command](io, resolveRoot(io, root), found.rest);
  } catch (error) {
    return fail(io, error, (error) => usage(io, found.command, options, error));
  }
}
