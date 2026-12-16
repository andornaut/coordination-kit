// The dispatcher matches the longest command path first.
import { resolve } from "node:path";

import { errorMessage, parseOptions } from "./commands/args.ts";
import { docsAudit, docsCompact } from "./commands/documentation.ts";
import { graph, graphWhy } from "./commands/graph.ts";
import { channel } from "./commands/harness/channel.ts";
import { harnessDoctor } from "./commands/harness/doctor.ts";
import { claudeReady, codexReady, harnessReady } from "./commands/harness/ready.ts";
import { harnessSelect } from "./commands/harness/select.ts";
import { init, projectRegister } from "./commands/project/init.ts";
import {
  taskAiReview,
  taskApprove,
  taskApproveReview,
  taskClose,
  taskFind,
  taskLinkReview,
  taskList,
  taskMerge,
  taskOpenReview,
  taskPropose,
  taskReady,
  taskReplaceDependency,
  taskShow,
  taskStart,
  taskVerify,
  taskWorkFile,
} from "./commands/project/tasks.ts";
import { toolsInstall } from "./commands/project/toolInstall.ts";
import { roleRename } from "./commands/roleRename.ts";
import { eventsIngest, reviewDeliver, reviewShow } from "./commands/runner.ts";
import { skillsInstall, skillsSync } from "./commands/skills.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { artifactClose, artifactList, artifactTrack } from "./commands/store/artifacts.ts";
import {
  compactionActivate,
  compactionArchiveRead,
  compactionCancel,
  compactionPolicyList,
  compactionPolicyRevoke,
  compactionPolicySet,
  compactionPrepare,
  compactionReserve,
} from "./commands/store/compaction.ts";
import { historyPrune } from "./commands/store/historyPrune.ts";
import {
  historyResetActivate,
  historyResetPlan,
  historyResetPrepare,
  historyResetRetire,
} from "./commands/store/historyReset.ts";
import {
  storeCompactionPlanCommand,
  storeExportCommand,
  storeImportCommand,
  storeRebuildCommand,
  storeRetireCommand,
} from "./commands/store/maintenance.ts";
import {
  inbox,
  msgDone,
  msgHistory,
  msgRetain,
  msgSend,
  msgStatus,
  msgTransfer,
} from "./commands/store/messages.ts";
import {
  decisionList,
  holdList,
  holdRelease,
  holdSet,
  policyHoldRelease,
  policyHoldSet,
  questionAnswer,
  questionCancel,
  questionCloseLegacy,
  questionList,
  questionOpen,
  questionProject,
} from "./commands/store/questions.ts";
import { requestClose } from "./commands/store/requests.ts";
import { type SelectedAccess, withCommandGeneration } from "./commands/store/selected.ts";
import {
  handoffActive,
  handoffOpen,
  handoffReady,
  handoffShow,
  handoffState,
  sessionStart,
} from "./commands/store/session.ts";
import {
  workBlock,
  workCheck,
  workEvidence,
  workFinish,
  workHistory,
  workReady,
  workReport,
  workReview,
  workShow,
  workStart,
  workUnblock,
} from "./commands/work.ts";
import { workFind } from "./commands/workFind.ts";
import { workCompact, workMigrate, workSync } from "./commands/workJournal.ts";
import {
  coordinatorRoot,
  EXIT_INVALID,
  EXIT_OK,
  EXIT_USAGE,
  type Handler,
  type Io,
} from "./core/cli/io.ts";
import type { Options } from "./core/cli/usage.ts";
import { cliIdentity, VERSION } from "./core/cli/version.ts";
import { discoverExternalRoot, loadExternalLayout } from "./core/configuration/external.ts";
import { localGit } from "./core/git.ts";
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

function rootKind(command: Command) {
  const { group } = SPECS[command];
  return group === "work" || group === "project" || group === "docs" ? group : "workspace";
}

const ROOT_HELP = {
  docs: "Repository, defaulting to the working directory.",
  project: "Primary Git checkout, defaulting to the working directory.",
  work:
    "Repository, defaulting to the working directory.\n--coordinator-root DIR defaults to " +
    "COORDINATION_KIT_ROOT then DELIVERY_KIT_ROOT.",
  workspace:
    "Coordinator workspace, defaulting to COORDINATION_KIT_ROOT, then DELIVERY_KIT_ROOT, then the working directory.",
};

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
      rootKind(command) === "workspace"
        ? "--coordinator-root DIR (or --root DIR)"
        : "--repository-root DIR (or --root DIR)",
      ROOT_HELP[rootKind(command)],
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
  "  coordination-kit init --preview     Preview standalone setup",
  "  coordination-kit task list          List standalone tasks",
  "  coordination-kit work check         Validate repository work files",
  "  coordination-kit msg inbox --peek   Check unread messages without recording delivery",
  "  coordination-kit status             Show workspace progress",
  "",
  "Topics:",
  "  Project setup       init, project, skills, tools",
  "  Tasks and work      task, work, docs, status, graph",
  "  Coordination        msg, question, hold, decision, request, review",
  "  Sessions            session, handoff, role, harness, claude, codex",
  "  Maintenance         store, artifact",
  "  Delivery            events",
  "",
  "Use help TOPIC for preferred forms or help TOPIC VERB for syntax and root defaults.",
  "Try coordination-kit help work or coordination-kit help work find.",
  "Use -h or --help after any command. Use --version or --version --json for version details.",
  "",
].join("\n");
const HANDLERS: Readonly<Record<Command, Handler>> = {
  "artifact close": artifactClose,
  "artifact list": artifactList,
  "artifact track": artifactTrack,
  "claude channel": channel,
  "claude ready": claudeReady,
  "codex ready": codexReady,
  "decision list": decisionList,
  "docs audit": docsAudit,
  "docs compact": docsCompact,
  "events ingest": eventsIngest,
  graph,
  "graph why": graphWhy,
  "handoff active": handoffActive,
  "handoff open": handoffOpen,
  "handoff ready": handoffReady,
  "handoff show": handoffShow,
  "handoff state": handoffState,
  "harness doctor": harnessDoctor,
  "harness ready": harnessReady,
  "harness select": harnessSelect,
  "hold list": holdList,
  "hold policy-release": policyHoldRelease,
  "hold policy-set": policyHoldSet,
  "hold release": holdRelease,
  "hold set": holdSet,
  init,
  "msg done": msgDone,
  "msg history": msgHistory,
  "msg inbox": inbox,
  "msg retain": msgRetain,
  "msg send": msgSend,
  "msg status": msgStatus,
  "msg transfer": msgTransfer,
  "project register": projectRegister,
  "question answer": questionAnswer,
  "question cancel": questionCancel,
  "question close-legacy": questionCloseLegacy,
  "question list": questionList,
  "question open": questionOpen,
  "question project": questionProject,
  "request close": requestClose,
  "review deliver": reviewDeliver,
  "review show": reviewShow,
  "role rename": roleRename,
  "session start": sessionStart,
  "skills install": skillsInstall,
  "skills sync": skillsSync,
  status,
  "store compaction activate": compactionActivate,
  "store compaction archive read": compactionArchiveRead,
  "store compaction cancel": compactionCancel,
  "store compaction plan": storeCompactionPlanCommand,
  "store compaction policy list": compactionPolicyList,
  "store compaction policy revoke": compactionPolicyRevoke,
  "store compaction policy set": compactionPolicySet,
  "store compaction prepare": compactionPrepare,
  "store compaction reserve": compactionReserve,
  "store export": storeExportCommand,
  "store history prune": historyPrune,
  "store history reset activate": historyResetActivate,
  "store history reset plan": historyResetPlan,
  "store history reset prepare": historyResetPrepare,
  "store history reset retire": historyResetRetire,
  "store import": storeImportCommand,
  "store rebuild": storeRebuildCommand,
  "store retire": storeRetireCommand,
  "task approve": taskApprove,
  "task approve-review": taskApproveReview,
  "task close": taskClose,
  "task find": taskFind,
  "task link-review": taskLinkReview,
  "task list": taskList,
  "task merge": taskMerge,
  "task open-review": taskOpenReview,
  "task propose": taskPropose,
  "task ready": taskReady,
  "task replace-dependency": taskReplaceDependency,
  "task review": taskAiReview,
  "task show": taskShow,
  "task start": taskStart,
  "task verify": taskVerify,
  "task work-file": taskWorkFile,
  "tools install": toolsInstall,
  "work block": workBlock,
  "work check": workCheck,
  "work compact": workCompact,
  "work evidence": workEvidence,
  "work find": workFind,
  "work finish": workFinish,
  "work history": workHistory,
  "work migrate": workMigrate,
  "work ready": workReady,
  "work report": workReport,
  "work review": workReview,
  "work show": workShow,
  "work start": workStart,
  "work sync": workSync,
  "work unblock": workUnblock,
};
const ROOT_FLAGS = [
  "--root",
  "--repository-root",
  "--coordinator-root",
  "--external-root",
] as const;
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

function resolveRoots(io: Io, roots: Roots, command: Command) {
  const kind = rootKind(command);
  const workspace = kind === "workspace";
  const primary = workspace ? "--coordinator-root" : "--repository-root";
  if (roots["--root"] !== undefined && roots[primary] !== undefined) {
    throw new Error(`choose either --root or ${primary}`);
  }
  const secondary = workspace ? "--repository-root" : "--coordinator-root";
  if (kind !== "work" && roots[secondary] !== undefined) {
    throw new Error(`${command} does not use ${secondary}`);
  }
  const explicit = roots[primary] ?? roots["--root"];
  const inherited = workspace && explicit === undefined ? coordinatorRoot(io.env) : undefined;
  const root = explicit ?? inherited ?? io.cwd;
  if (inherited !== undefined) {
    return { io: { ...io, inheritedWorkspaceRoot: true }, root };
  }
  const coordinator = roots["--coordinator-root"];
  return {
    io: kind === "work" && coordinator !== undefined ? { ...io, coordinatorRoot: coordinator } : io,
    root,
  };
}

function commandOf(args: readonly string[]) {
  const match = PATHS.find(({ words }) => words.every((word, index) => args[index] === word));
  return match === undefined
    ? undefined
    : { command: match.command, rest: args.slice(match.words.length) };
}

function externalCommand(command: Command): boolean {
  return (
    (command.startsWith("task ") &&
      command !== "task open-review" &&
      command !== "task link-review") ||
    command === "project register" ||
    command === "session start" ||
    command === "tools install"
  );
}

export async function main(
  io: Io,
  argv: readonly string[],
  selected?: SelectedAccess,
): Promise<number> {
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
    const root = roots["--coordinator-root"] ?? roots["--root"] ?? io.cwd;
    return withCommandGeneration(io, selected, root, "--version", args, (scoped) => {
      try {
        const { distSha256, version } = cliIdentity(scoped.entry);
        scoped.out(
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
        scoped.err(`coordination-kit: ${errorMessage(error)}\n`);
        return EXIT_INVALID;
      }
    });
  }
  const found = commandOf(args);
  if (found === undefined) {
    io.err(topicHelp(args) ?? USAGE);
    return EXIT_USAGE;
  }
  try {
    const resolved = resolveRoots(io, roots, found.command);
    const explicitExternal = roots["--external-root"] ?? io.externalRoot;
    const source = resolve(io.cwd, roots["--repository-root"] ?? roots["--root"] ?? io.cwd);
    const creatingExternal =
      found.command === "init" && found.rest.some((word) => word === "--external");
    const externalRoot =
      found.command === "init" && explicitExternal !== undefined
        ? explicitExternal
        : !selected &&
            roots["--coordinator-root"] === undefined &&
            (!resolved.io.inheritedWorkspaceRoot || explicitExternal !== undefined)
          ? discoverExternalRoot(
              localGit(io.env),
              source,
              io.env,
              explicitExternal === undefined ? undefined : resolve(io.cwd, explicitExternal),
            )
          : undefined;
    if (explicitExternal !== undefined && (selected || roots["--coordinator-root"] !== undefined)) {
      throw new Error("--external-root cannot be combined with a selected workspace");
    }
    if (creatingExternal && externalRoot === undefined) {
      if (selected) {
        throw new Error("an external install cannot be initialized from a selected workspace");
      }
      return await init(resolved.io, resolved.root, found.rest);
    }
    if (externalRoot !== undefined) {
      if (found.command === "init") {
        return await init(
          { ...resolved.io, externalRoot: resolve(io.cwd, externalRoot) },
          resolved.root,
          found.rest,
        );
      }
      if (!externalCommand(found.command)) {
        io.err(
          found.command === "work sync"
            ? "coordination-kit: external installs keep work local; work sync is unavailable\n"
            : `coordination-kit: ${found.command} is unavailable in an external install\n`,
        );
        return EXIT_INVALID;
      }
      const layout = loadExternalLayout(source, externalRoot);
      return await HANDLERS[found.command]({ ...io, externalRoot }, layout.root, found.rest);
    }
    if (selected && roots["--coordinator-root"] === undefined && roots["--root"] === undefined) {
      io.err("coordination-kit: cutover-root\n");
      return EXIT_INVALID;
    }
    return await withCommandGeneration(
      resolved.io,
      selected,
      resolved.root,
      found.command,
      found.rest,
      (scoped) => HANDLERS[found.command](scoped, resolved.root, found.rest),
    );
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_USAGE;
  }
}
