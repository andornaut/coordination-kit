// Every command's options: the one source for argument parsing and for the help text, so a flag a
// command accepts always appears in exact-command help.
import { type CommandSpec, formSynopsis, usageText } from "../core/cli/usage.ts";
import { CHECK_OPTIONS } from "./check.ts";
import { GRAPH_SHOW_OPTIONS, GRAPH_WHY_OPTIONS } from "./graph.ts";
import { MIGRATE_OPTIONS } from "./migrate.ts";
import { INIT_OPTIONS } from "./project/init.ts";
import { INSTALL_OPTIONS } from "./project/toolInstall.ts";
import { RENAME_OPTIONS } from "./rename.ts";
import { ROLE_CHECK_OPTIONS } from "./roleCheck.ts";
import { ROLE_LIST_OPTIONS, WAKE_OPTIONS } from "./roleList.ts";
import { STATUS_SPEC } from "./status.ts";
import { HISTORY_PRUNE_OPTIONS } from "./store/historyPrune.ts";
import { STORE_REBUILD_OPTIONS } from "./store/maintenance.ts";
import {
  INBOX_OPTIONS,
  MSG_CLOSE_OPTIONS,
  MSG_HISTORY_OPTIONS,
  MSG_PEEK_OPTIONS,
  MSG_SEND_OPTIONS,
  MSG_TRANSFER_OPTIONS,
} from "./store/messages.ts";
import {
  HOLD_LIST_OPTIONS,
  HOLD_RELEASE_OPTIONS,
  HOLD_SET_OPTIONS,
  QUESTION_ANSWER_OPTIONS,
  QUESTION_CANCEL_OPTIONS,
  QUESTION_LINK_OPTIONS,
  QUESTION_LIST_OPTIONS,
  QUESTION_OPEN_OPTIONS,
} from "./store/questions.ts";
import {
  HANDOFF_ID_OPTIONS,
  HANDOFF_OPEN_OPTIONS,
  HANDOFF_READY_OPTIONS,
  JOIN_OPTIONS,
} from "./store/session.ts";
import {
  WORK_AI_REVIEW_OPTIONS,
  WORK_BLOCK_OPTIONS,
  WORK_CANCEL_OPTIONS,
  WORK_COMMIT_OPTIONS,
  WORK_FILE_OPTIONS,
  WORK_ITEM_OPTIONS,
  WORK_LIST_OPTIONS,
  WORK_PR_OPTIONS,
  WORK_PROPOSE_OPTIONS,
  WORK_READY_OPTIONS,
  WORK_REPLACE_OPTIONS,
  WORK_START_OPTIONS,
  WORK_VERIFY_OPTIONS,
} from "./work.ts";
const BINARY = "coordination-kit";
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  also: "ID",
  app: "ID",
  body: "TEXT",
  "body-file": "FILE",
  by: "user|ROLE",
  "depends-on": "[APP:]WORK_ID",
  evidence: "REF",
  from: "ADDRESS",
  id: "SAFE_ID",
  key: "KEY",
  limit: "N",
  link: "KIND=REF",
  option: "LABEL",
  "option-json": "JSON",
  owner: "ADDRESS",
  "poll-seconds": "SECONDS",
  reason: "TEXT",
  role: "ROLE",
  since: "ISO_TIMESTAMP",
  "superseded-by": "ID",
  supersedes: "D<N>",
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
    | "graph"
    | "role"
    | "wake";
}
const INBOX = {
  forms: [["all?"]],
  group: "msg",
  options: INBOX_OPTIONS,
  summary: "collect your session role's open messages with their bodies and record delivery",
} as const satisfies GroupedSpec;
/** Commands by their words: a noun group and its verb. */
/* eslint-disable sort-keys -- Specification order is the public command help order. */
export const SPECS = {
  init: {
    forms: [["project?", "role?"]],
    group: "project",
    options: INIT_OPTIONS,
    summary:
      "set up Coordination Kit in a Git repository, defaulting the project ID from its checkout",
    values: { project: "ID" },
  },
  install: {
    forms: [["archives"]],
    group: "project",
    options: INSTALL_OPTIONS,
    summary: "install pinned tool archives from a local directory",
    values: { archives: "DIR" },
  },
  join: {
    forms: [["[ADDRESS]"], ["ADDRESS", "default-role"], ["ADDRESS", "default-role?", "replace"]],
    group: "session",
    options: JOIN_OPTIONS,
    summary:
      "bind this session to a role, resume its binding or take over an ended session's role " +
      "with --replace, then record the session start and sync managed skills",
  },
  "msg send": {
    forms: [
      ["to", "default-role?", "from?", "key?", "body-file", "link?"],
      ["to", "default-role?", "from?", "key?", "body", "link?"],
    ],
    group: "msg",
    options: MSG_SEND_OPTIONS,
    summary:
      "store a message from your session role, the operator or --from, then attempt one guarded " +
      "wake; exit 3 is a permanent refusal",
  },
  "msg inbox": INBOX,
  "msg peek": {
    forms: [["id?"]],
    group: "msg",
    options: MSG_PEEK_OPTIONS,
    summary:
      "list your session role's open messages, or read one message with its wake diagnostics, " +
      "without recording anything",
    values: { id: "ID" },
  },
  "msg close": {
    forms: [
      ["ID", "work?", "superseded-by?", "question?", "evidence?"],
      ["ID", "superseded-by", "also", "work?", "evidence?"],
    ],
    group: "msg",
    options: MSG_CLOSE_OPTIONS,
    summary:
      "close as handled or superseded, optionally citing the linked user answer as question:ID evidence",
    values: { question: "SAFE_ID" },
  },
  "msg transfer": {
    forms: [["ID", "to", "evidence", "acceptance?"]],
    group: "msg",
    options: MSG_TRANSFER_OPTIONS,
    summary:
      "transfer a collected original to live canonical work, a pending decision, or a successor",
    values: { acceptance: "MESSAGE_ID", to: "work:[APP:]WORK_ID|question:ID|message:ID" },
  },
  "msg history": {
    forms: [["id?", "since?", "limit?"]],
    group: "msg",
    options: MSG_HISTORY_OPTIONS,
    summary: "read message event metadata in order, optionally touching the addressed roles",
    values: { id: "ADDRESS" },
  },
  "store rebuild": {
    forms: [[]],
    group: "store",
    options: STORE_REBUILD_OPTIONS,
    summary: "verify the event hash chain and recreate every projection from the events",
  },
  "store prune": {
    forms: [
      ["account-path?", "retire-projections?", "target-bytes?"],
      ["retire-wake-receipt"],
      ["apply", "plan-sha256", "retire-wake-receipt"],
      ["apply", "plan-sha256", "account-path?", "retire-projections?", "target-bytes?"],
    ],
    group: "store",
    options: HISTORY_PRUNE_OPTIONS,
    summary:
      "preview or apply an exact forward-only history prune without making a copy, and remove " +
      "redundant Codex wake receipts; --retire-wake-receipt is deprecated and removed in " +
      "Coordination Kit 21",
    values: {
      "account-path": "ABSOLUTE_PATH",
      "plan-sha256": "SHA256",
      "retire-wake-receipt": "UUID",
      "target-bytes": "BYTES",
    },
  },
  "question open": {
    forms: [
      ["id?", "title", "work?", "option?", "message?", "depends-on?"],
      ["id?", "title", "work?", "option-json", "message?", "depends-on?"],
    ],
    group: "decisions",
    options: QUESTION_OPEN_OPTIONS,
    summary:
      "record your session role's prompt and choices, optionally linking a collected original " +
      "for msg close --question",
    values: { message: "UUID" },
  },
  "question answer": {
    forms: [["id", "work?", "text", "by?", "supersedes?"]],
    group: "decisions",
    options: QUESTION_ANSWER_OPTIONS,
    summary:
      "record the answer and close the question; write the decision into the recorded work item, if any",
  },
  "question link": {
    forms: [["id", "work?", "store-only?"]],
    group: "decisions",
    options: QUESTION_LINK_OPTIONS,
    summary:
      "link or retry an answer, or permanently keep a linked unnumbered answer in the store only",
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
    summary: "list questions in opening order, each answered one with its decision",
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
    summary: "list holds in setting order, optionally owned by or holding the addressed roles",
    values: { id: "ADDRESS", state: "active|released" },
  },
  "handoff open": {
    forms: [["HARNESS", "[ADDRESS...]"]],
    group: "session",
    options: HANDOFF_OPEN_OPTIONS,
    summary:
      "open a handoff to HARNESS (claude or codex) for the addressed roles, or every role on the other harness",
  },
  "handoff ready": {
    forms: [["[ADDRESS]"]],
    group: "session",
    options: HANDOFF_READY_OPTIONS,
    summary:
      "record your role, or the addressed role whose source session ended, ready and set its handoff hold",
  },
  "handoff send": {
    forms: [["id"]],
    group: "session",
    options: HANDOFF_ID_OPTIONS,
    summary: "mark a handoff sent once every role is ready",
    values: { id: "ID" },
  },
  "handoff complete": {
    forms: [["id"]],
    group: "session",
    options: HANDOFF_ID_OPTIONS,
    summary:
      "make the target harness effective for every role, release the handoff holds and wake each role",
    values: { id: "ID" },
  },
  "handoff cancel": {
    forms: [["id"]],
    group: "session",
    options: HANDOFF_ID_OPTIONS,
    summary: "keep each role on its source harness, release the handoff holds and wake each role",
    values: { id: "ID" },
  },
  "handoff show": {
    forms: [["id?"]],
    group: "session",
    options: HANDOFF_ID_OPTIONS,
    summary: "print a handoff, else the latest, with per-role ready times and its holds",
    values: { id: "ID" },
  },
  "role list": {
    forms: [["[ADDRESS...]"]],
    group: "role",
    options: ROLE_LIST_OPTIONS,
    summary: "print registered roles with their launch facts as JSON; needs no session",
  },
  "role check": {
    forms: [["[ADDRESS...]"]],
    group: "role",
    options: ROLE_CHECK_OPTIONS,
    summary:
      "check each role's binding, its conversation on its harness and the Codex control socket; " +
      "exit 1 unless all pass",
  },
  "wake status": {
    forms: [[]],
    group: "wake",
    options: WAKE_OPTIONS,
    summary: "print whether workspace wakes are paused",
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
    summary: "resume workspace wakes",
  },
  "wake channel": {
    forms: [["poll-seconds?"]],
    group: "wake",
    options: { "poll-seconds": { type: "string" } },
    summary:
      "the stdio server your Claude session starts; emits one notification per wake of its role",
  },
  status: STATUS_SPEC,
  check: {
    forms: [["[APP]"]],
    group: "check",
    options: CHECK_OPTIONS,
    summary:
      "validate work files, design indexes and documentation links; list rules and shortening candidates",
  },
  migrate: {
    forms: [[]],
    group: "project",
    options: MIGRATE_OPTIONS,
    summary:
      "convert the configuration for Coordination Kit 21: apply and remove each renamed entry " +
      "and give global: reviewer skills their slug form",
  },
  rename: {
    forms: [["FROM", "TO"]],
    group: "project",
    options: RENAME_OPTIONS,
    summary:
      "rename an app (APP NEW) or one of its roles (APP/ROLE APP/NEW) in the configuration, " +
      "the registry, the store's history and the work files' owners",
  },
  "work list": {
    forms: [["[TEXT]"], ["closed", "since", "audit?"]],
    group: "work",
    options: WORK_LIST_OPTIONS,
    summary:
      "list the open work items and requests with their milestones, the items whose ID or title " +
      "matches TEXT, or those closed since a date or timestamp",
  },
  "work show": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "print a work item: its owner, state, store record and covering holds",
  },
  "work history": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "print a work-file item's store events in order",
  },
  "work propose": {
    forms: [["WORK", "owner?", "title", "description", "depends-on?", "ai-review?"]],
    group: "work",
    options: WORK_PROPOSE_OPTIONS,
    summary: "propose WORK, as [APP:]PREFIX-NNNN, for a role of its app (its default or only role)",
    values: { "ai-review": "required|off", description: "TEXT" },
  },
  "work start": {
    forms: [["WORK", "parent?", "dispatch?"]],
    group: "work",
    options: WORK_START_OPTIONS,
    summary: "start open, unheld work; starting a proposed item approves it",
    values: { dispatch: "SESSION_OR_CHECKOUT", parent: "[APP:]WORK_ID" },
  },
  "work file": {
    forms: [["WORK", "design?", "write?"]],
    group: "work",
    options: WORK_FILE_OPTIONS,
    summary:
      "print the work file; --write creates a proposed item's file and index row in .worktrees/WORK",
    values: { design: "AREA" },
  },
  "work commit": {
    forms: [["WORK", "SHA", "stage?", "ref?"]],
    group: "work",
    options: WORK_COMMIT_OPTIONS,
    summary: "record a stage commit of a work-file item (implemented by default)",
    values: { ref: "REF", stage: "implemented|merged|verified|published|deployed" },
  },
  "work block": {
    forms: [["WORK", "reason", "owner?"]],
    group: "work",
    options: WORK_BLOCK_OPTIONS,
    summary:
      "record a work-file item blocked, with a reason and an optional role that can clear it",
  },
  "work unblock": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "clear a work-file item's open block",
  },
  "work ai-review": {
    forms: [["WORK"], ["WORK", "head", "base?"]],
    group: "work",
    options: WORK_AI_REVIEW_OPTIONS,
    summary: "review the checkout HEAD for a work-file item, or a proposed item's candidate",
    values: { base: "SHA", head: "SHA" },
  },
  "work ready": {
    forms: [
      ["WORK"],
      ["WORK", "branch", "head", "base?", "summary", "evidence", "refresh-policy?"],
    ],
    group: "work",
    options: WORK_READY_OPTIONS,
    summary: "record a started item ready for integration after its AI review",
    values: { base: "SHA", branch: "BRANCH", evidence: "TEXT", head: "SHA", summary: "TEXT" },
  },
  "work pr": {
    forms: [["WORK", "number?"]],
    group: "work",
    options: WORK_PR_OPTIONS,
    summary: "open a pull or merge request for a proposed item's pushed candidate, or link one",
    values: { number: "N" },
  },
  "work merge": {
    forms: [["WORK"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "merge a proposed item's approved candidate through its request or by push",
  },
  "work verify": {
    forms: [["WORK", "evidence?"]],
    group: "work",
    options: WORK_VERIFY_OPTIONS,
    summary:
      "observe the item's merge on its default branch and its required checks, then close it",
  },
  "work cancel": {
    forms: [["WORK", "reason?"]],
    group: "work",
    options: WORK_CANCEL_OPTIONS,
    summary: "decline or cancel a proposed item, or close a work-file item marked cancelled",
  },
  "work replace-dependency": {
    forms: [["WORK", "dependency", "replacement"]],
    group: "work",
    options: WORK_REPLACE_OPTIONS,
    summary: "replace a proposed item's dependency",
    values: { dependency: "[APP:]WORK_ID", replacement: "[APP:]WORK_ID" },
  },
  "work compact": {
    forms: [["[APP]"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "reduce an app's settled work to terminal receipts for synchronization",
  },
  "work sync": {
    forms: [["[APP]"]],
    group: "work",
    options: WORK_ITEM_OPTIONS,
    summary: "synchronize an app's work journal on its checkout's journal branch",
  },
  "graph show": {
    forms: [["[WORK]", "depth?"]],
    group: "graph",
    options: GRAPH_SHOW_OPTIONS,
    summary: "print the decision graph, or a work item's neighbourhood (depth 2 by default)",
    values: { depth: "N" },
  },
  "graph why": {
    forms: [["DECISION"]],
    group: "graph",
    options: GRAPH_WHY_OPTIONS,
    summary: "print a decision's supersedes chain with each item's approved line, if any",
  },
} as const satisfies Readonly<Record<string, GroupedSpec>>;
/* eslint-enable sort-keys */
export type Command = keyof typeof SPECS;

/**
 * Render the ID before any other positional argument, including handoff state. When another form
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
