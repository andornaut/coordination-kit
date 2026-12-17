// The dispatcher matches the longest command path first.
import { resolve } from "node:path";

import { errorMessage, fail, parseOptions, usageHint } from "./commands/args.ts";
import { check } from "./commands/check.ts";
import { graphShow, graphWhy } from "./commands/graph.ts";
import { channel } from "./commands/harness/channel.ts";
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
import { discoverExternalRoot, loadExternalLayout } from "./core/configuration/external.ts";
import { localGit } from "./core/git.ts";
import { StoreError } from "./store/types.ts";
const COMMANDS: readonly Command[] = Object.keys(SPECS) as Command[];
const PATHS = COMMANDS.map((command) => ({ command, words: command.split(" ") })).sort(
  (a, b) => b.words.length - a.words.length,
);
const GLOBAL_OPTIONS = {
  "--help": { help: { type: "boolean" } },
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
      ...(command === "init" || externalCommand(command)
        ? ["--external-root DIR selects an external standalone install."]
        : []),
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
  "  coordination-kit work list          List work items and their milestones",
  "  coordination-kit check              Validate work files and documentation",
  "  coordination-kit msg peek           Read open messages without recording delivery",
  "  coordination-kit status             Show workspace progress",
  "",
  "Topics:",
  "  Project setup       init, install, rename",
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
const ROOT_FLAGS = ["--root", "--external-root"] as const;
type Roots = Partial<Record<(typeof ROOT_FLAGS)[number], string>>;

/** Remove root options anywhere before the terminator, preserving all other arguments. */
function extractRoots(args: string[]): Roots {
  const roots: Roots = {};
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    const flag = ROOT_FLAGS.find((name) => token === name || token.startsWith(`${name}=`));
    if (flag === undefined) {
      continue;
    }
    if (roots[flag] !== undefined) {
      throw new Error(`${flag} is given more than once`);
    }
    const separate = token === flag;
    const value = separate ? args[at + 1] : token.slice(flag.length + 1);
    if (!value || (separate && value.startsWith("--"))) {
      throw new Error(`${flag} needs a directory`);
    }
    roots[flag] = value;
    args.splice(at, separate ? 2 : 1);
    at--;
  }
  return roots;
}

/** The root: `--root`, then a nonempty COORDINATION_KIT_ROOT, then the working directory. */
function resolveRoot(io: Io, roots: Roots): { readonly root: string; readonly inherited: boolean } {
  const explicit = roots["--root"];
  const inherited = explicit === undefined ? io.env.COORDINATION_KIT_ROOT || undefined : undefined;
  return { inherited: inherited !== undefined, root: explicit ?? inherited ?? io.cwd };
}

function commandOf(args: readonly string[]) {
  const match = PATHS.find(({ words }) => words.every((word, index) => args[index] === word));
  return match === undefined
    ? undefined
    : { command: match.command, rest: args.slice(match.words.length) };
}

/** Work verbs over proposed items run in an external install; it has no forge or journal branch. */
const EXTERNAL_WORK = new Set<Command>([
  "work propose",
  "work start",
  "work file",
  "work ready",
  "work ai-review",
  "work merge",
  "work verify",
  "work cancel",
  "work replace-dependency",
  "work list",
  "work show",
]);

function externalCommand(command: Command): boolean {
  return EXTERNAL_WORK.has(command) || command === "join" || command === "install";
}

export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let roots;
  try {
    roots = extractRoots(args);
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [word] = args;
  const last = args.at(-1);
  if (word === "-h" && args.length === 1) {
    io.out(USAGE);
    return EXIT_OK;
  }
  if (args.length > 1 && (word === "help" || last === "--help" || last === "-h")) {
    const help = topicHelp(word === "help" ? args.slice(1) : args.slice(0, -1));
    if (help !== undefined) {
      io.out(help);
      return EXIT_OK;
    }
  }
  if (word === "help" || word === "--help" || word === "--version") {
    let json;
    try {
      const options: Options = GLOBAL_OPTIONS[word];
      json = parseOptions(options, word === "help" ? args.slice(1) : args).values.json;
    } catch (error) {
      io.err(`coordination-kit: ${errorMessage(error)}\n${USAGE}`);
      return EXIT_USAGE;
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
    io.err(topicHelp(args) ?? USAGE);
    return EXIT_USAGE;
  }
  try {
    const resolved = resolveRoot(io, roots);
    const explicitExternal = roots["--external-root"] ?? io.externalRoot;
    const source = resolve(io.cwd, resolved.root);
    const creatingExternal =
      found.command === "init" && found.rest.some((word) => word === "--external");
    // A root inherited from COORDINATION_KIT_ROOT is a coordinator: it has no external install
    // unless one is named.
    const externalRoot =
      found.command === "init" && explicitExternal !== undefined
        ? explicitExternal
        : !resolved.inherited || explicitExternal !== undefined
          ? discoverExternalRoot(
              localGit(io.env),
              source,
              io.env,
              explicitExternal === undefined ? undefined : resolve(io.cwd, explicitExternal),
            )
          : undefined;
    if (creatingExternal && externalRoot === undefined) {
      return await init(io, resolved.root, found.rest);
    }
    if (externalRoot !== undefined) {
      if (found.command === "init") {
        return await init(
          { ...io, externalRoot: resolve(io.cwd, externalRoot) },
          resolved.root,
          found.rest,
        );
      }
      if (!externalCommand(found.command)) {
        throw new StoreError("external-install-unsupported");
      }
      const layout = loadExternalLayout(source, externalRoot);
      return await HANDLERS[found.command]({ ...io, externalRoot }, layout.root, found.rest);
    }
    return await HANDLERS[found.command](io, resolved.root, found.rest);
  } catch (error) {
    return fail(io, error, (error) => {
      const message = errorMessage(error);
      const hint = usageHint(found.command, SPECS[found.command].options, error);
      io.err(`${message === "" ? "" : `coordination-kit: ${message}\n`}${hint}`);
      return EXIT_USAGE;
    });
  }
}
