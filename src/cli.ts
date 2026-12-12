// coordination-kit command dispatcher. Every command is a noun group and its verb. Commands resolve
// game-coordinator from --root, COORDINATION_KIT_ROOT, DELIVERY_KIT_ROOT or
// the working directory, in that order; the work group reads --root as the repository instead.
import { errorMessage, parseOptions } from "./commands/args.ts";
import { docsAudit, docsCompact } from "./commands/documentation.ts";
import { graph, graphWhy } from "./commands/graph.ts";
import { channel } from "./commands/harness/channel.ts";
import { harnessDoctor } from "./commands/harness/doctor.ts";
import { claudeReady, codexReady, harnessReady } from "./commands/harness/ready.ts";
import { harnessSelect } from "./commands/harness/select.ts";
import { init, projectRegister } from "./commands/project/init.ts";
import {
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
import { eventsIngest, reviewDeliver, reviewShow } from "./commands/runner.ts";
import { skillsInstall, skillsSync } from "./commands/skills.ts";
import { type Command, commandUsage, GROUPS, SPECS, synopsis } from "./commands/spec.ts";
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
  msgDecide,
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
  workShow,
  workStart,
  workUnblock,
} from "./commands/work.ts";
import { workFind } from "./commands/workFind.ts";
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
const COMMANDS: readonly Command[] = Object.keys(SPECS) as Command[];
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
  work: "Repository, defaulting to the working directory. Store via COORDINATION_KIT_ROOT or DELIVERY_KIT_ROOT.",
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
      `--root DIR or --root=DIR  ${ROOT_HELP[rootKind(command)]}`,
      ...children.flatMap(describeCommand),
      "",
    ].join("\n");
  }
  if (words.length !== 1) {
    return undefined;
  }
  const commands = COMMANDS.filter((name) => name.startsWith(`${words[0]} `));
  if (commands.length === 0) {
    return undefined;
  }
  return [
    `usage: coordination-kit ${words[0]} VERB [options] [--root DIR]`,
    "",
    ...commands.flatMap(describeCommand),
    "",
    `Run coordination-kit ${words[0]} VERB --help for root defaults and syntax.`,
    "",
  ].join("\n");
}

/** Help text, generated from each command's parser options and grouped by audience. */
const USAGE = [
  "usage: coordination-kit COMMAND [options] [--root DIR]",
  ...Object.entries(GROUPS).flatMap(([group, heading]) => [
    "",
    `${heading[0]?.toUpperCase() ?? ""}${heading.slice(1)}:`,
    ...COMMANDS.filter((command) => SPECS[command].group === group).flatMap(describeCommand),
  ]),
  "",
  "  help, -h, --help  print this text",
  "  help TOPIC        list verbs or show one command, e.g. help work or help work find",
  "  COMMAND -h        same as COMMAND --help or help COMMAND",
  "  --version         print the version",
  "  --version --json  print {schema, version, distSha256} as one JSON line",
  "",
  "--root DIR or --root=DIR can appear once before the -- option terminator.",
  "init, project, skills and task use the primary Git checkout, defaulting to the working directory.",
  "Except for work find, work uses --root for the repository and reads its",
  "coordinator root from COORDINATION_KIT_ROOT or DELIVERY_KIT_ROOT.",
  "work find uses the same coordinator root as status.",
  "docs uses --root for the repository, defaulting to the working directory.",
  "Other commands use --root, COORDINATION_KIT_ROOT, DELIVERY_KIT_ROOT or the working directory,",
  "in that order.",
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
  inbox,
  init,
  "msg decide": msgDecide,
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
  "session start": sessionStart,
  "skills install": skillsInstall,
  "skills sync": skillsSync,
  status,
  "store compaction-activate": compactionActivate,
  "store compaction-archive-read": compactionArchiveRead,
  "store compaction-cancel": compactionCancel,
  "store compaction-plan": storeCompactionPlanCommand,
  "store compaction-policy-list": compactionPolicyList,
  "store compaction-policy-revoke": compactionPolicyRevoke,
  "store compaction-policy-set": compactionPolicySet,
  "store compaction-prepare": compactionPrepare,
  "store compaction-reserve": compactionReserve,
  "store export": storeExportCommand,
  "store history-prune": historyPrune,
  "store history-reset-activate": historyResetActivate,
  "store history-reset-plan": historyResetPlan,
  "store history-reset-prepare": historyResetPrepare,
  "store history-reset-retire": historyResetRetire,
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
  "task show": taskShow,
  "task start": taskStart,
  "task verify": taskVerify,
  "task work-file": taskWorkFile,
  "work block": workBlock,
  "work check": workCheck,
  "work evidence": workEvidence,
  "work find": workFind,
  "work finish": workFinish,
  "work history": workHistory,
  "work ready": workReady,
  "work report": workReport,
  "work show": workShow,
  "work start": workStart,
  "work unblock": workUnblock,
};
/** Extract one global root option before the option terminator. */
function extractRoot(args: string[]): {
  root?: string;
  error?: string;
} {
  let root: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    const separate = token === "--root";
    if (!separate && !token.startsWith("--root=")) {
      continue;
    }
    if (root !== undefined) {
      return { error: "--root is given more than once" };
    }
    const value = separate ? args[at + 1] : token.slice("--root=".length);
    if (value === undefined || value === "" || (separate && value.startsWith("--"))) {
      return { error: "--root needs a directory" };
    }
    root = value;
    args.splice(at, separate ? 2 : 1);
    at--;
  }
  return root === undefined ? {} : { root };
}
/** The command a line names: a noun group and its verb, or a single-word command. */
function commandOf(args: readonly string[]):
  | {
      command: Command;
      rest: string[];
    }
  | undefined {
  const [first = "", second = ""] = args;
  const pair = `${first} ${second}`;
  if (Object.hasOwn(SPECS, pair)) {
    return { command: pair as Command, rest: args.slice(2) };
  }
  if (Object.hasOwn(SPECS, first) && !first.includes(" ")) {
    return { command: first as Command, rest: args.slice(1) };
  }
  return undefined;
}
export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  const extracted = extractRoot(args);
  if (extracted.error !== undefined) {
    io.err(`coordination-kit: ${extracted.error}\n${USAGE}`);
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
  const root =
    extracted.root ??
    (rootKind(found.command) === "workspace" ? coordinatorRoot(io.env) : undefined) ??
    io.cwd;
  try {
    return await HANDLERS[found.command](io, root, found.rest);
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_USAGE;
  }
}
