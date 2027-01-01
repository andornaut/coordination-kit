// Every command's options: the one source for argument parsing and for the help text, so a flag a
// command accepts always appears in exact-command help.
import { type CommandSpec, formSynopsis, usageText } from "../core/cli/usage.ts";
import { EFFORTS } from "../core/configuration/launch.ts";
import { HARNESSES } from "../registry/schema.ts";
import { HARNESS_OPTIONS } from "./args.ts";
import {
  INSTRUCT_OPTIONS,
  OBSERVE_OPTIONS,
  REGROUP_OPTIONS,
  START_OPTIONS,
  STOP_OPTIONS,
} from "./launch/options.ts";
import { INIT_OPTIONS } from "./setup/init.ts";
import { PROJECT_ADD_OPTIONS } from "./setup/projectAdd.ts";
import { STORE_PRUNE_OPTIONS } from "./store/maintenance.ts";
import { MSG_HISTORY_OPTIONS, MSG_LIST_OPTIONS, MSG_SEND_OPTIONS } from "./store/messages.ts";
import {
  QUESTION_ANSWER_OPTIONS,
  QUESTION_CANCEL_OPTIONS,
  QUESTION_LIST_OPTIONS,
  QUESTION_OPEN_OPTIONS,
} from "./store/questions.ts";
import { JOIN_OPTIONS } from "./store/session.ts";
import { SUMMARY_CLOSE_OPTIONS, SUMMARY_START_OPTIONS } from "./summary.ts";
import {
  WORK_BLOCK_OPTIONS,
  WORK_CLOSE_OPTIONS,
  WORK_LIST_OPTIONS,
  WORK_NEW_OPTIONS,
  WORK_SYNC_OPTIONS,
  WORK_TAKE_OPTIONS,
} from "./work.ts";

/** The global option that names the workspace. */
export const WORKSPACE_OPTION = "workspace";
/** The global options, each with the placeholder of its value, or null for a flag. */
export const GLOBAL_OPTIONS: Readonly<Record<string, string | null>> = {
  [WORKSPACE_OPTION]: "DIR",
  format: "text|json",
  help: null,
  version: null,
};
const BINARY = "coordination-kit";
const HARNESS_NAMES = HARNESSES.join("|");
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  before: "DATE",
  body: "TEXT",
  "body-file": "FILE",
  from: "ADDRESS",
  id: "ID",
  key: "KEY",
  limit: "N",
  link: "KIND:ID",
  option: "LABEL",
  owner: "ADDRESS",
  project: "ID",
  reason: "TEXT",
  role: "ROLE",
  "scope-file": "FILE",
  since: "DATE",
  text: "TEXT",
  "text-file": "FILE",
  title: "TEXT",
  to: "ADDRESS",
  work: "[PROJECT:]WORK_ID",
};
const MSG_LIST = {
  forms: [["peek?"]],
  options: MSG_LIST_OPTIONS,
  summary:
    "take the messages offered to your session and list them with their bodies beside your " +
    "role's other open messages, closing those for information only; close each other one with " +
    "msg close once handled; --peek lists them without taking them",
} as const satisfies CommandSpec;
const SELECT_FORMS = [["ADDRESS...", "harness?"], ["harness"], ["all"]] as const;
const STOP_FORMS = [
  ["ADDRESS...", "harness?", "now?"],
  ["harness", "now?"],
  ["all", "now?"],
] as const;
/** Commands by their words: a noun group and its verb. */
/* eslint-disable sort-keys -- Specification order is the public command help order. */
export const SPECS = {
  init: {
    forms: [["project?", "name?", "short?", "role?"]],
    options: INIT_OPTIONS,
    summary:
      "make this repository a workspace, or refresh and upgrade it; the repository is the first project, " +
      "whose ID and short name come from the directory name unless --project and --short give them; " +
      "--role, given at least twice, names the project's roles; where package.json names " +
      "Coordination Kit, a newer copy than the installed one installs itself",
    values: { project: "ID", name: "NAME", short: "SHORT" },
  },
  status: {
    forms: [["[ADDRESS...]"]],
    options: {},
    summary:
      "pending questions, unread messages, sessions, the delivery runner, and what is live, " +
      "in progress and next, of every project, or of the projects (PROJECT) and roles (PROJECT/ROLE) named",
  },
  check: {
    forms: [["[PROJECT...]"]],
    options: {},
    summary:
      "validate work files, role instructions and remotes of every project, or of the projects named; " +
      "without a name also the launch settings, and Delivery Kit when delivery is configured",
  },
  "workspace move": {
    forms: [["PATH"]],
    options: {},
    summary:
      "move this workspace with its whole store, configuration and kit to PATH, the checkout of one of its " +
      "projects or a new or empty folder, while no session of it runs; the old folder stays as a project " +
      "when it was one; run it again to finish an interrupted move",
  },
  "project add": {
    forms: [
      ["PATH...", "project?", "name?", "short?", "role?"],
      ["PATH...", "move"],
      ["move", "from"],
    ],
    options: PROJECT_ADD_OPTIONS,
    summary:
      "add the project of each PATH, the top of a primary Git checkout, to the workspace; the project ID " +
      "and short name come from the directory name; the options need a single PATH, and --role, " +
      "given at least twice, names the project's roles; --move brings the projects over from the workspace " +
      "that has them, or every project of --from, with their roles, sessions, open questions, " +
      "unread messages and work in progress, while no session of theirs runs",
    values: { project: "ID", name: "NAME", short: "SHORT", from: "PATH" },
  },
  "project rename": {
    forms: [["PROJECT", "NEW"]],
    options: {},
    summary:
      "rename a project in the configuration, the registry, the store's history, and its " +
      "instructions file",
  },
  "project remove": {
    forms: [["PROJECT"]],
    options: {},
    summary:
      "remove a project without running sessions or started work from the configuration and the " +
      "registry, keeping its store history, and list what it leaves open",
  },
  "role add": {
    forms: [["PROJECT/NEW"]],
    options: {},
    summary:
      "add a role to a project; the only role of a project takes the role name it had before, else " +
      "PROJECT/main, in the configuration, the registry and the store's history; " +
      "roles without instructions get a file to fill in",
  },
  "role remove": {
    forms: [["PROJECT/ROLE"]],
    options: {},
    summary:
      "remove a role without running sessions or started work from a project with several, keeping its " +
      "store history and instructions file, and list what it leaves open; its work files go to the " +
      "default role, and one remaining role becomes PROJECT",
  },
  "role rename": {
    forms: [["PROJECT/OLD", "PROJECT/NEW"]],
    options: {},
    summary:
      "rename a role of a project in the configuration, the registry, the store's history, the " +
      "project's work files, and its instructions file",
  },
  "session join": {
    forms: [["[ADDRESS]"], ["ADDRESS", "harness", "conversation"]],
    options: JOIN_OPTIONS,
    summary:
      "join this session to a role, which has one session per harness, or resume its membership; " +
      "for a session that you opened yourself, since session start joins those it starts; " +
      "it records the start and prints the rules " +
      "for its work; with --harness and --conversation, join another session",
    values: { conversation: "ID", harness: HARNESS_NAMES },
  },
  "session remove": {
    forms: [["[ADDRESS]", "harness?"]],
    options: HARNESS_OPTIONS,
    summary:
      "remove this session, or that of the role at ADDRESS, from its role; --harness says which " +
      "when the role has several",
    values: { harness: HARNESS_NAMES },
  },
  "session list": {
    forms: [["[ADDRESS...]", "harness?"]],
    options: HARNESS_OPTIONS,
    summary:
      "list roles with their sessions, each session's harness and which one leads; of every role, " +
      "or of the projects (PROJECT) and roles (PROJECT/ROLE) named; --harness lists only its " +
      "sessions; needs no session",
    values: { harness: HARNESS_NAMES },
  },
  "session lead": {
    forms: [["ADDRESS...", "harness"]],
    options: HARNESS_OPTIONS,
    summary:
      "make the session of a harness the lead in every role of each project (PROJECT) and in each role " +
      "(PROJECT/ROLE) named, or in none when one has no session of it; it starts and stops nothing, so the " +
      "former lead keeps running until session stop ADDRESS --harness OLD",
    values: { harness: HARNESS_NAMES },
  },
  "session start": {
    forms: [
      ["[ADDRESS...]", "trust?"],
      ["[ADDRESS...]", "harness", "lead?", "model?", "effort?", "trust?"],
      ["ADDRESS", "harness", "task|task-file", "model?", "effort?", "trust?"],
      ["ADDRESS", "harness", "work", "reassign?", "model?", "effort?", "trust?"],
    ],
    options: START_OPTIONS,
    summary:
      "start the sessions of every role, or of the projects (PROJECT) and roles (PROJECT/ROLE) named, in tmux " +
      "and resume their conversations, or keep those that run; first updates the harnesses that it launches, unless " +
      "the user configuration turns autoUpdate off; --harness starts only its sessions " +
      "and creates one in each role that has none; --lead then makes those the leads, and a former lead " +
      "keeps running until session stop [ADDRESS...] --harness OLD; --model and --effort are for the sessions " +
      "that it creates; --trust agrees that the harness trusts a " +
      "directory; without ADDRESS it also starts a managed delivery runner; --task runs a one-off task of " +
      "the role in a session of its own at the address ADDRESS/task-N, beside any others, and msg close of " +
      "the task ends it; --task-file - reads stdin; --work gives such a session an open item of the role, at " +
      "ADDRESS/WORK_ID, and it ends once the item is closed, dropped or given to another session; --reassign takes " +
      "the item from a session that runs",
    values: {
      effort: EFFORTS.join("|"),
      harness: HARNESS_NAMES,
      model: "MODEL",
      task: "TEXT",
      "task-file": "FILE",
      trust: "PATH",
      work: "[PROJECT:]WORK_ID",
    },
  },
  "session stop": {
    forms: STOP_FORMS,
    options: STOP_OPTIONS,
    summary:
      "end sessions, keeping their conversations, and remove one-off ones whose task or work item is finished; " +
      "waits up to 10 minutes for each to be idle and leaves one that stays busy running; " +
      "--now does not wait and interrupts a turn; --all ends all or none, pauses wakes and stops a " +
      "managed delivery runner; a session that stops itself is stopped by a process of its own; " +
      "needs ADDRESS, --harness or --all",
    values: { harness: HARNESS_NAMES },
  },
  "session restart": {
    forms: STOP_FORMS,
    options: STOP_OPTIONS,
    summary:
      "stop sessions as session stop does, and start the same ones; waits as it does, and --now " +
      "does not; takes the same selection",
    values: { harness: HARNESS_NAMES },
  },
  "session regroup": {
    forms: SELECT_FORMS,
    options: REGROUP_OPTIONS,
    summary:
      "put live sessions under their repository in the Claude or Codex app, without a restart; " +
      "waits up to 10 minutes for each to be idle and skips one that stays busy; takes the same " +
      "selection as session stop",
    values: { harness: HARNESS_NAMES },
  },
  "session instruct": {
    forms: SELECT_FORMS,
    options: INSTRUCT_OPTIONS,
    summary:
      "send live sessions their startup instructions, or what changed in them; takes the same " +
      "selection as session stop",
    values: { harness: HARNESS_NAMES },
  },
  "session observe": {
    forms: [["pane"]],
    options: OBSERVE_OPTIONS,
    summary:
      "check the Codex session of a tmux pane after its title changed, and record the thread that " +
      "a reset started; the hook of the pane runs it",
    values: { pane: "%ID" },
  },
  "msg send": {
    forms: [["to", "harness?", "from?", "key?", "body|body-file", "link?", "fyi?"]],
    options: MSG_SEND_OPTIONS,
    summary:
      "store a message from your role, the operator or --from to a role, an item or one session, " +
      "then attempt its wake; --to with --harness means the role's " +
      "session on that harness; --fyi marks it as information only, which wakes nobody and closes " +
      "when read; the address can be of another workspace on this machine; --body-file - reads stdin; " +
      "exit 3 is a permanent refusal",
    values: {
      harness: HARNESS_NAMES,
      to: "ADDRESS|PROJECT:WORK_ID",
    },
  },
  "msg list": MSG_LIST,
  "msg show": {
    forms: [["ID"]],
    options: {},
    summary: "read one message with its body and wake diagnostics, without recording anything",
  },
  "msg close": {
    forms: [["ID..."]],
    options: {},
    summary:
      "close messages as handled, all or none; closing the one-off task of a session also ends the session",
  },
  "msg history": {
    forms: [["[ADDRESS...]", "since?", "limit?"]],
    options: MSG_HISTORY_OPTIONS,
    summary: "read message event metadata in order, optionally touching the addressed roles",
  },
  "question open": {
    forms: [["id?", "text|text-file", "work?", "option?"]],
    options: QUESTION_OPEN_OPTIONS,
    summary: "record your session role's prompt and choices; --text-file - reads stdin",
  },
  "question answer": {
    forms: [["id", "work?", "text|text-file"]],
    options: QUESTION_ANSWER_OPTIONS,
    summary:
      "record the user's exact answer and close the question, and print the decision line for the answer's " +
      "work file; --text-file - reads stdin",
  },
  "question cancel": {
    forms: [["id", "reason"]],
    options: QUESTION_CANCEL_OPTIONS,
    summary: "cancel a pending question",
  },
  "question list": {
    forms: [["[ADDRESS...]", "state?"]],
    options: QUESTION_LIST_OPTIONS,
    summary:
      "list questions in opening order, each answered one with its answer; of every role, or of " +
      "the projects (PROJECT) and roles (PROJECT/ROLE) named",
    values: { state: "pending|answered|cancelled" },
  },
  "instructions list": {
    forms: [[]],
    options: {},
    summary: "list the instructions for agents with one line each; reads nothing",
  },
  "instructions show": {
    forms: [["NAME"]],
    options: {},
    summary:
      "print the instructions for agents that NAME names: use, how to use the kit without a role; setup, " +
      "how to set it up, add to a workspace and upgrade it; work, the rules for work in a role; status, how " +
      "to report the status to the user; review, how to review a change; needs no session",
  },
  "work list": {
    forms: [
      ["[TEXT]", "all?"],
      ["state?", "all?"],
      ["state=closed", "since?", "all?"],
    ],
    options: WORK_LIST_OPTIONS,
    summary:
      "list the open work items with their milestones, the items whose ID or title " +
      "matches TEXT, or the closed ones, since a date or timestamp with --since; of the project of the " +
      "working directory, or of every project with --all or outside a project checkout",
    values: { state: "open|closed" },
  },
  "work show": {
    forms: [["WORK"]],
    options: {},
    summary:
      "print a work item: its work file, owner, state, store record, assignee, branch and worktree",
  },
  "work history": {
    forms: [["WORK"]],
    options: {},
    summary: "print a work item's store events in order, also once its work file is deleted",
  },
  "work new": {
    forms: [
      ["[WORK]", "title", "scope|scope-file", "role?", "approved?", "plan?", "review?", "pr?"],
    ],
    options: WORK_NEW_OPTIONS,
    summary:
      "write the work file of a new item, proposed or approved, without committing it; the item " +
      "exists once the file is committed on the branch that this prints; WORK is [PROJECT:]PREFIX-NNNN, or " +
      "PROJECT: alone or nothing for the next free ID; with --plan, the item needs a plan that the user " +
      "approves before it is built; with --review, it needs a passing review before it closes; with " +
      "--pr, the file is written in a new worktree on a branch named after the item, which a person " +
      "merges through a pull request on GitHub; --scope-file, where - reads stdin, can have paragraphs and lists",
    values: { approved: "REF", scope: "TEXT" },
  },
  "work take": {
    forms: [["WORK", "parent?", "harness?", "reassign?"]],
    options: WORK_TAKE_OPTIONS,
    summary:
      "assign open work to the calling session, or from a plain shell to the session of its role, " +
      "which --harness chooses among several; the first take starts it and approves a proposed item",
    values: { harness: HARNESS_NAMES, parent: "[PROJECT:]WORK_ID" },
  },
  "work drop": {
    forms: [["WORK"]],
    options: {},
    summary: "give up a work item the calling session has",
  },
  "work block": {
    forms: [["WORK", "reason", "owner?"]],
    options: WORK_BLOCK_OPTIONS,
    summary:
      "record a work-file item blocked, with a reason and an optional role that can clear it",
  },
  "work unblock": {
    forms: [["WORK"]],
    options: {},
    summary: "clear a work-file item's open block",
  },
  "work review": {
    forms: [["WORK"]],
    options: {},
    summary:
      "have a fresh agent of the harness that the review settings name review the committed " +
      "change of an item, and record its verdict; an item that needs a review closes only after a pass; " +
      "exits 1 when changes are required",
  },
  "work close": {
    forms: [["WORK", "ci-timeout?", "unreviewed?"]],
    options: WORK_CLOSE_OPTIONS,
    summary:
      "close an item as its work file on the default branch says: a done item once its released " +
      "commit is pushed and its CI passed, or had no runs for 120 seconds, a cancelled or superseded one at once; " +
      "a one-off session of the item then ends; " +
      "--unreviewed, for the user in a plain shell, closes it without the review that it needs",
    values: { "ci-timeout": "DURATION", unreviewed: "REASON" },
  },
  "work sync": {
    forms: [["[PROJECT]", "resolve?"]],
    options: WORK_SYNC_OPTIONS,
    summary:
      "synchronize a project's work journal on its checkout's journal branch, settling conflicts " +
      "with --resolve",
    values: { resolve: "ID=local|published" },
  },
  "summary start": {
    forms: [["[PROJECT]", "before|limit"]],
    options: SUMMARY_START_OPTIONS,
    summary:
      "list the closed work files that closed before a date, or the first N to close, with " +
      "instructions to consolidate them into docs/summaries",
    values: { limit: "N" },
  },
  "summary close": {
    forms: [["[PROJECT]", "uncited?"]],
    options: SUMMARY_CLOSE_OPTIONS,
    summary:
      "check the summaries and write their index, then delete the work files they cover and the " +
      "links to them, without committing; --uncited confirms IDs that no summary cites",
    values: { uncited: "IDS" },
  },
  "store verify": {
    forms: [[]],
    options: {},
    summary: "verify the event hash chain, writing nothing, and print the event count and head",
  },
  "store prune": {
    forms: [["before?"]],
    options: STORE_PRUNE_OPTIONS,
    summary:
      "replace the journal with the events of open records; --before also keeps the records that " +
      "ended at or after a date or timestamp",
  },
  "wake pause": {
    forms: [[]],
    options: {},
    summary: "pause workspace wakes once every wake in progress has finished",
  },
  "wake resume": {
    forms: [[]],
    options: {},
    summary: "resume workspace wakes and wake the sessions that have messages waiting",
  },
  "wake next": {
    forms: [["harness", "conversation", "client", "from?", "hold-in?"]],
    options: {
      client: { type: "string" },
      conversation: { type: "string" },
      from: { multiple: true, type: "string" },
      harness: { type: "string" },
      "hold-in": { multiple: true, type: "string" },
    },
    summary:
      "what the wake service runs for a session: reads the last state as JSON from stdin, and prints " +
      "the wakes to announce and the files to watch",
    values: {
      client: "PID",
      conversation: "ID",
      from: "ID",
      harness: "claude|pi|pi-roam",
      "hold-in": "DIR",
    },
  },
  "service show": {
    forms: [[]],
    options: {},
    summary:
      "show whether the user's wake service runs, its version and its protocol; exits 1 when it " +
      "does not serve this kit",
  },
  "service unit": {
    forms: [[]],
    options: {},
    summary:
      "print a systemd user unit, or on macOS a launchd agent, that runs the wake service with " +
      "this copy of the kit",
  },
  "service run": {
    forms: [[]],
    options: {},
    summary: "wake the sessions of every workspace until it is stopped; one runs per user",
  },
  "completion bash": {
    forms: [[]],
    options: {},
    summary:
      "print the script that completes commands, options and the names of the workspace in bash; " +
      "source it in ~/.bashrc",
  },
  "completion suggest": {
    forms: [["[WORD...]"]],
    options: {},
    summary:
      "what the bash script runs on each Tab: takes after -- the words before the cursor, of which " +
      "the last is the one to complete, and prints one suggestion per line, or <FILE> for file names; reads only",
  },
  "harness extension": {
    forms: [["HARNESS"]],
    options: {},
    summary:
      "print the absolute path of what HARNESS loads: the extension file (pi) or plugin " +
      "folder (pi-roam)",
  },
} as const satisfies Readonly<Record<string, CommandSpec>>;
/* eslint-enable sort-keys */
export type Command = keyof typeof SPECS;

export const COMMANDS: readonly Command[] = Object.keys(SPECS) as Command[];
/** The commands that a harness or the shell runs. Help lists them apart, and completion leaves them out. */
export const NOT_BY_HAND: readonly Command[] = [
  "session observe",
  "wake next",
  "harness extension",
  "completion suggest",
];

const PATHS = COMMANDS.map((command) => ({ command, words: command.split(" ") })).sort(
  (a, b) => b.words.length - a.words.length,
);

/** The command that `args` start with, the longest one first, and the arguments after it. */
export function commandOf(args: readonly string[]) {
  const match = PATHS.find(({ words }) => words.every((word, index) => args[index] === word));
  return match === undefined
    ? undefined
    : { command: match.command, rest: args.slice(match.words.length) };
}

/** The placeholder of the value that the option `name` of a command takes. */
export function valueOf(spec: CommandSpec, name: string): string {
  return spec.values?.[name] ?? VALUES[name] ?? "VALUE";
}

/**
 * Render the ID before any other positional argument, including a state. When another form
 * names the ID explicitly, a form without it takes no ID.
 */
export function synopsis(command: Command): string[] {
  const spec: CommandSpec = SPECS[command];
  if (spec.options.id === undefined) {
    return formSynopsis(VALUES, command, spec);
  }
  const id = spec.values?.id ?? VALUES.id!;
  const explicit = spec.forms.some((form) => form.includes("id") || form.includes("id?"));
  return spec.forms.map((form) => {
    if (explicit && !form.includes("id") && !form.includes("id?")) {
      return formSynopsis(VALUES, command, { ...spec, forms: [form] })[0]!;
    }
    const subject = form.includes("id?") ? `[${id}]` : id;
    const rest = form.filter((token) => token !== "id" && token !== "id?");
    return formSynopsis(VALUES, `${command} ${subject}`, { ...spec, forms: [rest] })[0]!;
  });
}

/** The usage line a command prints with a usage error. */
export function commandUsage(command: Command): string {
  return usageText(BINARY, synopsis(command));
}
