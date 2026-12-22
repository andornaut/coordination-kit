// Every command's options: the one source for argument parsing and for the help text, so a flag a
// command accepts always appears in exact-command help.
import { type CommandSpec, formSynopsis, usageText } from "../core/cli/usage.ts";
import { CHECK_OPTIONS } from "./check.ts";
import { CREW_CHECK_OPTIONS } from "./crewCheck.ts";
import { CREW_LIST_OPTIONS, WAKE_OPTIONS } from "./crewList.ts";
import { INIT_OPTIONS } from "./project/init.ts";
import { RENAME_OPTIONS } from "./rename.ts";
import { RETIRE_OPTIONS } from "./retire.ts";
import { STATUS_SPEC } from "./status.ts";
import { STORE_REBUILD_OPTIONS } from "./store/maintenance.ts";
import {
  INBOX_OPTIONS,
  MSG_CLOSE_OPTIONS,
  MSG_HISTORY_OPTIONS,
  MSG_SEND_OPTIONS,
  MSG_SHOW_OPTIONS,
} from "./store/messages.ts";
import { STORE_PRUNE_OPTIONS } from "./store/prune.ts";
import {
  HOLD_LIST_OPTIONS,
  HOLD_RELEASE_OPTIONS,
  HOLD_SET_OPTIONS,
  QUESTION_ANSWER_OPTIONS,
  QUESTION_CANCEL_OPTIONS,
  QUESTION_LIST_OPTIONS,
  QUESTION_OPEN_OPTIONS,
} from "./store/questions.ts";
import { JOIN_OPTIONS, LEAVE_OPTIONS, REBIND_OPTIONS } from "./store/session.ts";
import {
  WORK_BLOCK_OPTIONS,
  WORK_CLOSE_OPTIONS,
  WORK_ITEM_OPTIONS,
  WORK_LIST_OPTIONS,
  WORK_NEW_OPTIONS,
  WORK_READY_OPTIONS,
  WORK_SYNC_OPTIONS,
  WORK_TAKE_OPTIONS,
} from "./work.ts";
const BINARY = "coordination-kit";
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  app: "ID",
  body: "TEXT",
  "body-file": "FILE",
  by: "user|CREW",
  crew: "CREW",
  "depends-on": "[APP:]WORK_ID",
  evidence: "REF",
  from: "ADDRESS",
  id: "SAFE_ID",
  key: "KEY",
  limit: "N",
  link: "KIND:ID",
  option: "LABEL",
  "option-json": "JSON",
  owner: "ADDRESS",
  poll: "DURATION",
  reason: "TEXT",
  since: "ISO_TIMESTAMP",
  "superseded-by": "ID",
  text: "TEXT",
  title: "TEXT",
  to: "ADDRESS",
  work: "[APP:]WORK_ID",
};
interface GroupedSpec extends CommandSpec {
  readonly group:
    | "msg"
    | "store"
    | "decisions"
    | "session"
    | "project"
    | "status"
    | "work"
    | "check"
    | "crew"
    | "app"
    | "wake"
    | "harness";
}
const INBOX = {
  forms: [["peek?"]],
  group: "msg",
  options: INBOX_OPTIONS,
  summary:
    "take the messages offered to your session and list them with their bodies beside your " +
    "crew's other open messages, closing those for information only; close each other one with " +
    "msg close once handled; --peek lists them without taking them",
  text: "default",
} as const satisfies GroupedSpec;
/** Commands by their words: a noun group and its verb. */
/* eslint-disable sort-keys -- Specification order is the public command help order. */
export const SPECS = {
  init: {
    forms: [["app?", "name?", "short?", "crew?"]],
    group: "project",
    options: INIT_OPTIONS,
    summary:
      "set up Coordination Kit in a Git repository, defaulting the app ID from its checkout; in " +
      "a workspace of several apps, write the managed AGENTS.md section of the root and each app checkout",
    values: { app: "ID", name: "NAME", short: "SHORT" },
  },
  "msg send": {
    forms: [
      ["to", "default-crew?", "from?", "key?", "body-file", "link?", "fyi?"],
      ["to", "default-crew?", "from?", "key?", "body", "link?", "fyi?"],
      ["session", "from?", "key?", "body-file", "link?", "fyi?"],
      ["session", "from?", "key?", "body", "link?", "fyi?"],
      ["workspace", "to=ADDRESS?", "default-crew?", "key?", "body-file", "link?", "fyi?"],
      ["workspace", "to=ADDRESS?", "default-crew?", "key?", "body", "link?", "fyi?"],
    ],
    group: "msg",
    options: MSG_SEND_OPTIONS,
    summary:
      "store a message from your crew, the operator or --from to a crew, an item or one session, " +
      "then attempt its wake; --fyi marks it as information only, which wakes nobody and closes " +
      "when read; --workspace sends to the root at PATH on this machine, by default to the " +
      "default crew of its app at the root; exit 3 is a permanent refusal",
    values: { session: "NAME", to: "ADDRESS|APP:WORK_ID", workspace: "PATH" },
  },
  "msg inbox": INBOX,
  "msg show": {
    forms: [["ID"]],
    group: "msg",
    options: MSG_SHOW_OPTIONS,
    summary: "read one message with its body and wake diagnostics, without recording anything",
    text: true,
  },
  "msg close": {
    forms: [["ID...", "work?", "superseded-by?", "question?", "evidence?"]],
    group: "msg",
    options: MSG_CLOSE_OPTIONS,
    summary:
      "close messages as handled or superseded, all or none, optionally citing the linked user answer as question:ID " +
      "evidence and recording the work item it continues in; REF is one word, such as commit:SHA",
    text: "default",
    values: { question: "SAFE_ID" },
  },
  "msg history": {
    forms: [["id?", "since?", "limit?"]],
    group: "msg",
    options: MSG_HISTORY_OPTIONS,
    summary: "read message event metadata in order, optionally touching the addressed crews",
    values: { id: "ADDRESS" },
  },
  "store rebuild": {
    forms: [[]],
    group: "store",
    options: STORE_REBUILD_OPTIONS,
    summary: "verify the event hash chain and recreate every projection from the events",
  },
  "store prune": {
    forms: [[]],
    group: "store",
    options: STORE_PRUNE_OPTIONS,
    summary: "replace the journal with the events of open records",
  },
  "question open": {
    forms: [
      ["id?", "title", "work?", "option?", "message?", "depends-on?"],
      ["id?", "title", "work?", "option-json", "message?", "depends-on?"],
    ],
    group: "decisions",
    options: QUESTION_OPEN_OPTIONS,
    summary:
      "record your session crew's prompt and choices, optionally linking a taken message " +
      "for msg close --question",
    values: { message: "UUID" },
  },
  "question answer": {
    forms: [["id", "work?", "text", "by?"]],
    group: "decisions",
    options: QUESTION_ANSWER_OPTIONS,
    summary:
      "record the answer and close the question, and print the decision line for the answer's " +
      "work file",
  },
  "question cancel": {
    forms: [["id", "reason"]],
    group: "decisions",
    options: QUESTION_CANCEL_OPTIONS,
    summary: "cancel a pending question",
  },
  "question list": {
    forms: [["id?", "state?"]],
    group: "decisions",
    options: QUESTION_LIST_OPTIONS,
    summary: "list questions in opening order, each answered one with its answer",
    values: { id: "ADDRESS", state: "pending|answered|cancelled" },
  },
  "hold set": {
    forms: [["id?", "TARGET", "reason"]],
    group: "decisions",
    options: HOLD_SET_OPTIONS,
    summary: "set a hold you own on an ADDRESS or an APP:WORK_ID work item",
    values: { id: "HOLD_ID" },
  },
  "hold release": {
    forms: [["id"]],
    group: "decisions",
    options: HOLD_RELEASE_OPTIONS,
    summary: "release your own hold",
    values: { id: "HOLD_ID" },
  },
  "hold list": {
    forms: [["id?", "state?"]],
    group: "decisions",
    options: HOLD_LIST_OPTIONS,
    summary: "list holds in setting order, optionally owned by or holding the addressed crews",
    values: { id: "ADDRESS", state: "active|released" },
  },
  "crew join": {
    forms: [
      ["[CREW]"],
      ["CREW", "default-crew"],
      ["CREW", "mistral-hook"],
      ["CREW", "default-crew?", "harness", "conversation"],
    ],
    group: "crew",
    options: JOIN_OPTIONS,
    summary:
      "join this session to a crew or resume its membership, refresh the managed AGENTS.md " +
      "sections and record its start; with --harness and --conversation, join another session",
    values: { conversation: "ID", harness: "claude|codex|mistral|pi|pi-roam" },
  },
  "crew leave": {
    forms: [["[SESSION]"]],
    group: "crew",
    options: LEAVE_OPTIONS,
    summary: "remove this session, or the named one, from its crew",
  },
  "crew list": {
    forms: [[]],
    group: "crew",
    options: CREW_LIST_OPTIONS,
    summary: "print every crew with its launch facts and sessions as JSON; needs no session",
  },
  "crew check": {
    forms: [["[CREW...]"]],
    group: "crew",
    options: CREW_CHECK_OPTIONS,
    summary:
      "check each session's conversation on its harness and whether it runs; exit 1 unless all " +
      "pass",
  },
  "crew rename": {
    forms: [["APP/OLD", "APP/NEW"]],
    group: "crew",
    options: RENAME_OPTIONS,
    summary:
      "rename a crew of an app in the configuration, the registry, the store's history and the " +
      "work files' crews",
  },
  "session rebind": {
    forms: [["SESSION", "from", "to"]],
    group: "session",
    options: REBIND_OPTIONS,
    summary: "move a Codex session to the thread a verified reset started",
    values: { from: "OLD_UUID", to: "NEW_UUID" },
  },
  "session end": {
    forms: [["CREW"]],
    group: "session",
    options: {},
    summary: "retire the exact Vibe session marker from the native session_end hook on stdin",
  },
  "app rename": {
    forms: [["APP", "NEW"]],
    group: "app",
    options: RENAME_OPTIONS,
    summary:
      "rename an app in the configuration, the registry, the store's history and the work " +
      "files' crews",
  },
  "app retire": {
    forms: [["APP"]],
    group: "app",
    options: RETIRE_OPTIONS,
    summary:
      "remove an app without running sessions or started work from the configuration and the " +
      "registry, keeping its store history, and list what it leaves open",
  },
  "wake pause": {
    forms: [[]],
    group: "wake",
    options: WAKE_OPTIONS,
    summary: "pause workspace wakes once every wake in progress has finished",
  },
  "wake resume": {
    forms: [[]],
    group: "wake",
    options: WAKE_OPTIONS,
    summary: "resume workspace wakes and wake the sessions that have messages waiting",
  },
  "wake serve": {
    forms: [["poll?"]],
    group: "wake",
    options: { poll: { type: "string" } },
    summary:
      "the stdio server your Claude session starts; emits one notification per wake of the session",
  },
  "harness wakes": {
    forms: [["harness", "conversation", "from?", "poll?"]],
    group: "harness",
    options: {
      conversation: { type: "string" },
      from: { multiple: true, type: "string" },
      harness: { type: "string" },
      poll: { type: "string" },
    },
    summary:
      "the wake relay a Pi session's extension or the Pi Roam plugin starts; prints one JSON " +
      "line per wake of the session until its input ends",
    values: { conversation: "ID", from: "ID", harness: "pi|pi-roam" },
  },
  "harness extension": {
    forms: [["HARNESS"]],
    group: "harness",
    options: {},
    summary:
      "print the absolute path of what HARNESS loads: the extension file (pi) or plugin " +
      "folder (pi-roam)",
  },
  status: STATUS_SPEC,
  check: {
    forms: [["[APP]"]],
    group: "check",
    options: CHECK_OPTIONS,
    summary: "validate work files, crew instructions and remotes",
  },
  "work list": {
    forms: [["[TEXT]"], ["state?"], ["state=closed", "since?", "audit?"]],
    group: "work",
    options: WORK_LIST_OPTIONS,
    summary:
      "list the open work items with their milestones, the items whose ID or title " +
      "matches TEXT, or the closed ones, since a date or timestamp with --since",
    text: true,
    values: { state: "open|closed" },
  },
  "work show": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary:
      "print a work item: its owner, state, store record, covering holds, assignee, branch " +
      "and worktree",
  },
  "work history": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "print a work-file item's store events in order",
  },
  "work new": {
    forms: [["WORK", "title", "scope", "crew?", "ai-review?", "approved?"]],
    group: "work",
    options: WORK_NEW_OPTIONS,
    summary:
      "write the work file of WORK, as [APP:]PREFIX-NNNN, proposed or approved, without " +
      "committing it; the item exists once the file is on the default branch",
    values: { "ai-review": "required|off", approved: "REF", scope: "TEXT" },
  },
  "work take": {
    forms: [["WORK", "parent?", "session?", "reassign?"]],
    group: "work",
    options: WORK_TAKE_OPTIONS,
    summary:
      "assign open, unheld work to the calling session, or to --session from the root; the " +
      "first take starts it and approves a proposed item",
    values: { parent: "[APP:]WORK_ID", session: "NAME" },
  },
  "work drop": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "give up a work item the calling session has",
  },
  "work file": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "print the work file's path",
  },
  "work block": {
    forms: [["WORK", "reason", "owner?"]],
    group: "work",
    options: WORK_BLOCK_OPTIONS,
    summary:
      "record a work-file item blocked, with a reason and an optional crew that can clear it",
  },
  "work unblock": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "clear a work-file item's open block",
  },
  "work review": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "review the checkout HEAD as the item's candidate",
  },
  "work ready": {
    forms: [["WORK", "summary", "evidence"]],
    group: "work",
    options: WORK_READY_OPTIONS,
    summary:
      "record a started item ready for integration after its AI review, with a summary and " +
      "evidence references",
    values: { evidence: "REF", summary: "TEXT" },
  },
  "work close": {
    forms: [["WORK", "ci-timeout?"]],
    group: "work",
    options: WORK_CLOSE_OPTIONS,
    summary:
      "close an item as its work file on the default branch says: a done item once its released " +
      "commit is pushed and its CI passed, or had no runs for 120 seconds, a cancelled or superseded one at once",
    values: { "ci-timeout": "DURATION" },
  },
  "work sync": {
    forms: [["[APP]", "resolve?"]],
    group: "work",
    options: WORK_SYNC_OPTIONS,
    summary:
      "synchronize an app's work journal on its checkout's journal branch, settling conflicts " +
      "with --resolve",
    values: { resolve: "ID=local|published" },
  },
} as const satisfies Readonly<Record<string, GroupedSpec>>;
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
