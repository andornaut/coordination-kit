// Every command's options: the one source for argument parsing and for the help text, so a flag a
// command accepts always appears in exact-command help.
import { type CommandSpec, formSynopsis, usageText } from "../core/cli/usage.ts";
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
import { STATUS_OPTIONS } from "./statusInstructions.ts";
import { STORE_PRUNE_OPTIONS } from "./store/maintenance.ts";
import { INBOX_OPTIONS, MSG_HISTORY_OPTIONS, MSG_SEND_OPTIONS } from "./store/messages.ts";
import {
  QUESTION_ANSWER_OPTIONS,
  QUESTION_CANCEL_OPTIONS,
  QUESTION_LIST_OPTIONS,
  QUESTION_OPEN_OPTIONS,
} from "./store/questions.ts";
import { JOIN_OPTIONS, REBIND_OPTIONS } from "./store/session.ts";
import { SUMMARY_CLOSE_OPTIONS, SUMMARY_START_OPTIONS } from "./summary.ts";
import {
  WORK_BLOCK_OPTIONS,
  WORK_CLOSE_OPTIONS,
  WORK_LIST_OPTIONS,
  WORK_NEW_OPTIONS,
  WORK_READY_OPTIONS,
  WORK_REVIEW_OPTIONS,
  WORK_SYNC_OPTIONS,
  WORK_TAKE_OPTIONS,
} from "./work.ts";
const BINARY = "coordination-kit";
const HARNESS_NAMES = HARNESSES.join("|");
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  before: "DATE",
  body: "TEXT",
  "body-file": "FILE",
  evidence: "REF",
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
  since: "DATE",
  text: "TEXT",
  title: "TEXT",
  to: "ADDRESS",
  work: "[PROJECT:]WORK_ID",
};
const INBOX = {
  forms: [["peek?"]],
  options: INBOX_OPTIONS,
  summary:
    "take the messages offered to your session and list them with their bodies beside your " +
    "role's other open messages, closing those for information only; close each other one with " +
    "msg close once handled; --peek lists them without taking them",
} as const satisfies CommandSpec;
const STOP_FORMS = [
  ["ADDRESS...", "session?", "harness?", "now?"],
  ["session", "harness?", "now?"],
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
    forms: [["[ADDRESS...]"], ["instructions"]],
    options: STATUS_OPTIONS,
    summary:
      "pending questions, unread messages, sessions, the delivery runner, and what is live, " +
      "in progress and next, of every project, or of the projects (PROJECT) and roles (PROJECT/ROLE) named; " +
      "--instructions prints only how an agent reports it",
  },
  check: {
    forms: [["[PROJECT...]"]],
    options: {},
    summary:
      "validate work files, role instructions and remotes of every project, or of the projects named; " +
      "without a name also the launch settings, and Delivery Kit when delivery is configured",
  },
  "project add": {
    forms: [
      ["PATH...", "project?", "name?", "short?", "role?"],
      ["PATH...", "move"],
      ["move", "workspace"],
    ],
    options: PROJECT_ADD_OPTIONS,
    summary:
      "add the project of each PATH, the top of a primary Git checkout, to the workspace; the project ID " +
      "and short name come from the directory name; the options need a single PATH, and --role, " +
      "given at least twice, names the project's roles; --move brings the projects over from the workspace " +
      "that has them, or every project of --workspace, with their roles, sessions, open questions, " +
      "unread messages and work in progress, while no session of theirs runs",
    values: { project: "ID", name: "NAME", short: "SHORT", workspace: "PATH" },
  },
  "project rename": {
    forms: [["PROJECT", "NEW"]],
    options: {},
    summary: "rename a project in the configuration, the registry and the store's history",
  },
  "project transfer": {
    forms: [["ADDRESS...", "harness"]],
    options: HARNESS_OPTIONS,
    summary:
      "make the session of a harness the lead in every role of each project (PROJECT) and in each role " +
      "(PROJECT/ROLE) named; it starts the session in a role that has none, when the root has launch " +
      "settings",
    values: { harness: HARNESS_NAMES },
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
      "add a role to a project; the only role of a project becomes PROJECT/main in the configuration, the " +
      "registry and the store's history, and its sessions keep their names; roles without " +
      "instructions get a file to fill in",
  },
  "role rename": {
    forms: [["PROJECT/OLD", "PROJECT/NEW"]],
    options: {},
    summary:
      "rename a role of a project in the configuration, the registry, the store's history and the " +
      "project's work files",
  },
  "session join": {
    forms: [
      ["[ADDRESS]"],
      ["ADDRESS", "vibe-hook"],
      ["ADDRESS", "harness", "conversation"],
      ["instructions"],
    ],
    options: JOIN_OPTIONS,
    summary:
      "join this session to a role, which has one session per harness, or resume its membership, " +
      "record its start and print the rules " +
      "for its work; with --harness and --conversation, join another session; --instructions " +
      "prints only the rules",
    values: { conversation: "ID", harness: HARNESS_NAMES },
  },
  "session leave": {
    forms: [["[SESSION]"]],
    options: {},
    summary: "remove this session, or the named one, from its role",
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
  "session check": {
    forms: [["[ADDRESS...]", "harness?"]],
    options: HARNESS_OPTIONS,
    summary:
      "show whether each session's conversation exists on its harness and whether it runs, for " +
      "--harness only its sessions; exit 1 only when the Codex control socket does not answer",
    values: { harness: HARNESS_NAMES },
  },
  "session start": {
    forms: [
      ["[ADDRESS...]", "harness?", "trust?"],
      ["[ADDRESS...]", "session", "trust?"],
    ],
    options: START_OPTIONS,
    summary:
      "start the sessions of every role, or of the projects (PROJECT) and roles (PROJECT/ROLE) named, in tmux " +
      "and resume their conversations, or keep those that run; --harness starts only its sessions " +
      "and creates one in each role that has none; --trust agrees that the harness trusts a " +
      "directory; without a selection it also starts a managed delivery runner",
    values: { harness: HARNESS_NAMES, session: "NAME", trust: "PATH" },
  },
  "session stop": {
    forms: STOP_FORMS,
    options: STOP_OPTIONS,
    summary:
      "end sessions once their turn ends or its time is over, keeping their conversations; --now " +
      "interrupts a turn; --all also pauses wakes and stops a managed delivery runner; a session " +
      "that stops itself is stopped by a process of its own",
    values: { harness: HARNESS_NAMES, session: "NAME" },
  },
  "session restart": {
    forms: STOP_FORMS,
    options: STOP_OPTIONS,
    summary: "stop sessions as session stop does, and start the same ones",
    values: { harness: HARNESS_NAMES, session: "NAME" },
  },
  "session regroup": {
    forms: [
      ["ADDRESS...", "session?", "harness?", "when-idle?"],
      ["session", "harness?", "when-idle?"],
      ["harness", "when-idle?"],
      ["all", "when-idle?"],
    ],
    options: REGROUP_OPTIONS,
    summary:
      "put live sessions under their repository in the Claude or Codex app, without a restart; " +
      "--when-idle waits up to 10 minutes for each session to be idle",
    values: { harness: HARNESS_NAMES, session: "NAME" },
  },
  "session instruct": {
    forms: [["ADDRESS...", "session?", "harness?"], ["session", "harness?"], ["harness"], ["all"]],
    options: INSTRUCT_OPTIONS,
    summary: "send live sessions their startup instructions, or what changed in them",
    values: { harness: HARNESS_NAMES, session: "NAME" },
  },
  "session rebind": {
    forms: [["SESSION", "from", "to"]],
    options: REBIND_OPTIONS,
    summary: "move a Codex session to the thread a verified reset started",
    values: { from: "OLD_UUID", to: "NEW_UUID" },
  },
  "session observe": {
    forms: [["pane"]],
    options: OBSERVE_OPTIONS,
    summary:
      "check the Codex session of a tmux pane after its title changed, and record the thread that " +
      "a reset started; the hook of the pane runs it",
    values: { pane: "%ID" },
  },
  "session end": {
    forms: [["ADDRESS"]],
    options: {},
    summary: "retire the exact Vibe session marker from the native session_end hook on stdin",
  },
  "msg send": {
    forms: [
      ["to|session", "harness?", "from?", "key?", "body|body-file", "link?", "fyi?"],
      ["workspace", "to=ADDRESS|session?", "harness?", "key?", "body|body-file", "link?", "fyi?"],
    ],
    options: MSG_SEND_OPTIONS,
    summary:
      "store a message from your role, the operator or --from to a role, an item or one session, " +
      "then attempt its wake; --to with --harness means the role's " +
      "session on that harness; --fyi marks it as information only, which wakes nobody and closes " +
      "when read; --workspace sends to the root at PATH on this machine, by default to the " +
      "default role of its project at the root; --body-file - reads stdin; exit 3 is a permanent refusal",
    values: {
      harness: HARNESS_NAMES,
      session: "NAME",
      to: "ADDRESS|PROJECT:WORK_ID",
      workspace: "PATH",
    },
  },
  "msg inbox": INBOX,
  "msg show": {
    forms: [["ID"]],
    options: {},
    summary: "read one message with its body and wake diagnostics, without recording anything",
  },
  "msg close": {
    forms: [["ID..."]],
    options: {},
    summary: "close messages as handled, all or none",
  },
  "msg history": {
    forms: [["[ADDRESS...]", "since?", "limit?"]],
    options: MSG_HISTORY_OPTIONS,
    summary: "read message event metadata in order, optionally touching the addressed roles",
  },
  "question open": {
    forms: [["id?", "title", "work?", "option?"]],
    options: QUESTION_OPEN_OPTIONS,
    summary: "record your session role's prompt and choices",
  },
  "question answer": {
    forms: [["id", "work?", "text"]],
    options: QUESTION_ANSWER_OPTIONS,
    summary:
      "record the user's exact answer and close the question, and print the decision line for the answer's " +
      "work file",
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
    forms: [["WORK", "title", "scope", "role?", "ai-review?", "approved?"]],
    options: WORK_NEW_OPTIONS,
    summary:
      "write the work file of WORK, as [PROJECT:]PREFIX-NNNN, proposed or approved, without " +
      "committing it; the item exists once the file is on the default branch",
    values: { "ai-review": "required|off", approved: "REF", scope: "TEXT" },
  },
  "work take": {
    forms: [["WORK", "parent?", "session?", "reassign?"]],
    options: WORK_TAKE_OPTIONS,
    summary:
      "assign open work to the calling session, or to the one --session names; the " +
      "first take starts it and approves a proposed item",
    values: { parent: "[PROJECT:]WORK_ID", session: "NAME" },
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
    forms: [["WORK"], ["instructions"]],
    options: WORK_REVIEW_OPTIONS,
    summary:
      "review the checkout HEAD as the item's candidate; --instructions prints only what a " +
      "reviewer is told by default, for any review, and reads nothing else",
  },
  "work ready": {
    forms: [["WORK", "summary", "evidence"]],
    options: WORK_READY_OPTIONS,
    summary:
      "record a started item ready for integration after its AI review, with a summary and " +
      "evidence references; repeat it to replace them",
    values: { evidence: "REF", summary: "TEXT" },
  },
  "work close": {
    forms: [["WORK", "ci-timeout?"]],
    options: WORK_CLOSE_OPTIONS,
    summary:
      "close an item as its work file on the default branch says: a done item once its released " +
      "commit is pushed and its CI passed, or had no runs for 120 seconds, a cancelled or superseded one at once",
    values: { "ci-timeout": "DURATION" },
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
  "wake serve": {
    forms: [["hold-in?"]],
    options: { "hold-in": { multiple: true, type: "string" } },
    summary:
      "the stdio server your Claude session starts; emits one notification per wake of the " +
      "session, but none while the process that started it works in a --hold-in directory",
    values: { "hold-in": "DIR" },
  },
  "wake stream": {
    forms: [["harness", "conversation", "from?"]],
    options: {
      conversation: { type: "string" },
      from: { multiple: true, type: "string" },
      harness: { type: "string" },
    },
    summary:
      "the wake relay a Pi session's extension or the Pi Roam plugin starts; prints one JSON " +
      "line per wake of the session until its input ends",
    values: { conversation: "ID", from: "ID", harness: "pi|pi-roam" },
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
