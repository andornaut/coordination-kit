// Every command's options: the one source for argument parsing and for the help text, so a flag a
// command accepts always appears in exact-command help.
import { type CommandSpec, formSynopsis, usageText } from "../core/cli/usage.ts";
import { CALLER } from "./args.ts";
import { DOCS_AUDIT_OPTIONS, DOCS_COMPACT_OPTIONS } from "./documentation.ts";
import { GRAPH_OPTIONS, GRAPH_WHY_OPTIONS } from "./graph.ts";
import { DOCTOR_OPTIONS } from "./harness/doctor.ts";
import { INIT_OPTIONS, PROJECT_REGISTER_OPTIONS } from "./project/init.ts";
import {
  TASK_AI_REVIEW_OPTIONS,
  TASK_APPROVE_OPTIONS,
  TASK_CLOSE_OPTIONS,
  TASK_FIND_OPTIONS,
  TASK_LINK_OPTIONS,
  TASK_PROPOSE_OPTIONS,
  TASK_READ_OPTIONS,
  TASK_READY_OPTIONS,
  TASK_REPLACE_OPTIONS,
  TASK_REVIEW_APPROVE_OPTIONS,
  TASK_START_OPTIONS,
  TASK_VERIFY_OPTIONS,
  TASK_WORK_FILE_OPTIONS,
  TASK_WRITE_OPTIONS,
} from "./project/tasks.ts";
import { TOOLS_INSTALL_OPTIONS } from "./project/toolInstall.ts";
import { RENAME_OPTIONS } from "./roleRename.ts";
import { EVENTS_INGEST_OPTIONS, REVIEW_DELIVER_OPTIONS, REVIEW_SHOW_OPTIONS } from "./runner.ts";
import { SKILLS_INSTALL_OPTIONS, SKILLS_SYNC_OPTIONS } from "./skills.ts";
import { STATUS_SPEC } from "./status.ts";
import {
  ARTIFACT_CLOSE_OPTIONS,
  ARTIFACT_LIST_OPTIONS,
  ARTIFACT_TRACK_OPTIONS,
} from "./store/artifacts.ts";
import {
  COMPACTION_ACTIVATE_OPTIONS,
  COMPACTION_ARCHIVE_READ_OPTIONS,
  COMPACTION_CANCEL_OPTIONS,
  COMPACTION_POLICY_LIST_OPTIONS,
  COMPACTION_POLICY_REVOKE_OPTIONS,
  COMPACTION_POLICY_SET_OPTIONS,
  COMPACTION_PREPARE_OPTIONS,
  COMPACTION_RESERVATION_OPTIONS,
} from "./store/compaction.ts";
import { HISTORY_PRUNE_OPTIONS } from "./store/historyPrune.ts";
import {
  HISTORY_RESET_ACTIVATE_OPTIONS,
  HISTORY_RESET_PLAN_OPTIONS,
  HISTORY_RESET_PREPARE_OPTIONS,
  HISTORY_RESET_RETIRE_OPTIONS,
} from "./store/historyReset.ts";
import {
  STORE_COMPACTION_PLAN_OPTIONS,
  STORE_EXPORT_OPTIONS,
  STORE_IMPORT_OPTIONS,
  STORE_REBUILD_OPTIONS,
  STORE_RETIRE_OPTIONS,
} from "./store/maintenance.ts";
import {
  INBOX_OPTIONS,
  MSG_DONE_OPTIONS,
  MSG_HISTORY_OPTIONS,
  MSG_RETAIN_OPTIONS,
  MSG_SEND_OPTIONS,
  MSG_STATUS_OPTIONS,
  MSG_TRANSFER_OPTIONS,
} from "./store/messages.ts";
import {
  DECISION_LIST_OPTIONS,
  HOLD_LIST_OPTIONS,
  HOLD_RELEASE_OPTIONS,
  HOLD_SET_OPTIONS,
  POLICY_HOLD_RELEASE_OPTIONS,
  POLICY_HOLD_SET_OPTIONS,
  QUESTION_ANSWER_OPTIONS,
  QUESTION_CANCEL_OPTIONS,
  QUESTION_CLOSE_LEGACY_OPTIONS,
  QUESTION_LIST_OPTIONS,
  QUESTION_OPEN_OPTIONS,
  QUESTION_PROJECT_OPTIONS,
} from "./store/questions.ts";
import { REQUEST_CLOSE_OPTIONS } from "./store/requests.ts";
import {
  HANDOFF_OPEN_OPTIONS,
  HANDOFF_ROLE_OPTIONS,
  HANDOFF_SHOW_OPTIONS,
  HANDOFF_STATE_OPTIONS,
  SESSION_START_OPTIONS,
} from "./store/session.ts";
import {
  WORK_BLOCK_OPTIONS,
  WORK_CHECK_OPTIONS,
  WORK_EVIDENCE_OPTIONS,
  WORK_FINISH_OPTIONS,
  WORK_OPTIONS,
  WORK_READ_OPTIONS,
  WORK_START_OPTIONS,
  WORK_WRITE_OPTIONS,
} from "./work.ts";
import { WORK_FIND_OPTIONS } from "./workFind.ts";
import { MIGRATE_OPTIONS } from "./workJournal.ts";
const BINARY = "coordination-kit";
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  also: "ID",
  app: "ID",
  approval: "REF",
  at: "ISO_TIMESTAMP",
  body: "TEXT",
  "body-file": "FILE",
  by: "user|ROLE",
  conversation: "UUID",
  "depends-on": "REPOSITORY:WORK_ID",
  evidence: "REF",
  "expected-revision": "N",
  harness: "claude|codex|default",
  id: "SAFE_ID",
  intent: "queue|unblock",
  limit: "N",
  link: "KIND=REF",
  "native-id": "ID",
  "next-boundary": "TEXT",
  option: "LABEL",
  "option-json": "JSON",
  owner: "ROLE",
  parent: "ROLE|UUID",
  "poll-seconds": "SECONDS",
  reason: "TEXT",
  role: "ROLE",
  since: "ISO_TIMESTAMP",
  slot: "ISO_TIMESTAMP",
  "superseded-by": "ID",
  supersedes: "D<N>",
  text: "TEXT",
  title: "TEXT",
  to: "ROLE",
  work: "WORK_ID",
  worker: "NAME",
};
interface GroupedSpec extends CommandSpec {
  readonly group:
    | "msg"
    | "store"
    | "decisions"
    | "session"
    | "request"
    | "harness"
    | "project"
    | "review"
    | "status"
    | "work"
    | "docs"
    | "graph";
}
const SCOPE = {
  app: { multiple: true, type: "string" },
  role: { multiple: true, type: "string" },
} as const;
const READY = {
  forms: [["app?", "role?"]],
  group: "harness",
  options: SCOPE,
  summary:
    "probe whether this harness can deliver now; prints one JSON line, exits 0 when ready, 1 when not",
} as const satisfies GroupedSpec;
const INBOX = {
  forms: [
    ["include-body?", "all?", "role?", "native-id?", "worker?"],
    ["peek", "role?", "native-id?", "worker?"],
  ],
  group: "msg",
  options: INBOX_OPTIONS,
  summary: "collect messages, or list unread metadata with --peek without recording delivery",
} as const satisfies GroupedSpec;
/** Commands by their words: a noun group and its verb. */
/* eslint-disable sort-keys -- Specification order is the public command help order. */
export const SPECS = {
  "artifact track": {
    forms: [
      ["path", "work", "purpose", "expires", "native-id?"],
      ["path", "task", "purpose", "expires", "native-id?"],
      ["path", "operation", "purpose", "expires", "native-id?"],
    ],
    group: "store",
    options: ARTIFACT_TRACK_OPTIONS,
    summary: "record the owner and expiry boundary for an exact disposable payload",
    values: {
      expires: "TEXT",
      operation: "message:UUID",
      path: "ABSOLUTE_PATH",
      purpose: "TEXT",
      work: "REPO:ID",
    },
  },
  "artifact close": {
    forms: [["path", "tracked-seq", "evidence", "native-id?"]],
    group: "store",
    options: ARTIFACT_CLOSE_OPTIONS,
    summary: "record release of an exact payload after its last consumer",
    values: { evidence: "REF", path: "ABSOLUTE_PATH", "tracked-seq": "SEQ" },
  },
  "artifact list": {
    forms: [["owner?", "under?"]],
    group: "store",
    options: ARTIFACT_LIST_OPTIONS,
    summary: "list payload receipts and audit explicitly selected scratch parents",
    values: { under: "ABSOLUTE_DIR" },
  },
  "docs audit": {
    forms: [["area?", "format?"]],
    group: "docs",
    options: DOCS_AUDIT_OPTIONS,
    summary:
      "audit tracked documentation links and list rules to verify against code (Markdown by default)",
    values: { area: "TOPIC", format: "markdown|json" },
  },
  "docs compact": {
    forms: [["plan?", "area?", "format?"]],
    group: "docs",
    options: DOCS_COMPACT_OPTIONS,
    summary:
      "prepare a read-only compaction plan for committed documentation (Markdown by default)",
    values: { area: "TOPIC", format: "markdown|json" },
  },
  init: {
    forms: [
      ["project?", "role?", "review?", "preview?"],
      ["project?", "role?", "review?", "provider", "repository", "preview?"],
      ["external", "project?", "remote?", "default-branch?", "preview?"],
    ],
    group: "project",
    options: INIT_OPTIONS,
    summary:
      "set up Coordination Kit in a Git repository, defaulting the project ID from its checkout",
    values: {
      "default-branch": "BRANCH",
      project: "ID",
      remote: "REMOTE",
      review: "off|chat|pr",
      provider: "github|gitlab",
      repository: "OWNER/REPO",
    },
  },
  "tools install": {
    forms: [["archives"]],
    group: "project",
    options: TOOLS_INSTALL_OPTIONS,
    summary: "install pinned tool archives from a local directory",
    values: { archives: "DIR" },
  },
  "skills install": {
    forms: [["SKILL", "harness", "scope?"]],
    group: "project",
    options: SKILLS_INSTALL_OPTIONS,
    summary: "install lifecycle, status, session, agent-cleanup or legacy handoff and recovery",
    values: { harness: "codex|claude", scope: "project" },
  },
  "skills sync": {
    forms: [["harness", "scope?", "adopt?"]],
    group: "project",
    options: SKILLS_SYNC_OPTIONS,
    summary: "install or update managed reusable skills and report local conflicts",
    values: { adopt: "SKILL=SHA256", harness: "codex|claude", scope: "project" },
  },
  "project register": {
    forms: [["role?", "harness?", "native-id?", "native-project-id?", "worktree?"]],
    group: "project",
    options: PROJECT_REGISTER_OPTIONS,
    summary: "register the sole configured role and unique native session by default",
    values: { harness: "claude|codex", "native-project-id": "ID", worktree: "PATH" },
  },
  "task propose": {
    forms: [["ID", "owner?", "title", "scope", "depends-on?", "role?", "native-id?"]],
    group: "project",
    options: TASK_PROPOSE_OPTIONS,
    summary: "record an idea with the sole configured role as the default owner",
    values: { scope: "TEXT", "depends-on": "[REPOSITORY:]TASK_ID" },
  },
  "task approve": {
    forms: [["ID", "approval", "role?", "native-id?"]],
    group: "project",
    options: TASK_APPROVE_OPTIONS,
    summary: "record the user's approval to build as the project maintainer",
  },
  "task start": {
    forms: [["ID", "dependency-root?", "role?", "native-id?"]],
    group: "project",
    options: TASK_START_OPTIONS,
    summary: "start a proposed or approved task",
    values: { "dependency-root": "DIR" },
  },
  "task close": {
    forms: [["ID", "as", "reason", "approval?", "role?", "native-id?"]],
    group: "project",
    options: TASK_CLOSE_OPTIONS,
    summary: "record a maintainer's decision to decline or cancel a task",
    values: { as: "declined|cancelled" },
  },
  "task replace-dependency": {
    forms: [
      ["ID", "dependency", "replacement", "approval", "dependency-root?", "role?", "native-id?"],
    ],
    group: "project",
    options: TASK_REPLACE_OPTIONS,
    summary: "explicitly replace a closed prerequisite before the dependant starts",
    values: { "dependency-root": "DIR", dependency: "TASK_ID", replacement: "TASK_ID" },
  },
  "task work-file": {
    forms: [["ID"], ["ID", "write", "worktree?"]],
    group: "project",
    options: TASK_WORK_FILE_OPTIONS,
    summary: "print the task work file or create it in a task worktree",
    values: { worktree: "PATH" },
  },
  "task ready": {
    forms: [
      [
        "ID",
        "branch",
        "head",
        "base?",
        "summary",
        "evidence",
        "refresh-policy?",
        "role?",
        "native-id?",
      ],
    ],
    group: "project",
    options: TASK_READY_OPTIONS,
    summary: "record an exact candidate and print its review packet",
    values: { branch: "BRANCH", head: "SHA", base: "SHA", summary: "TEXT" },
  },
  "task approve-review": {
    forms: [["ID", "head", "approval", "revision?", "role?", "native-id?"]],
    group: "project",
    options: TASK_REVIEW_APPROVE_OPTIONS,
    summary: "record the user's approval to merge this exact revision",
    values: { head: "SHA", revision: "SHA" },
  },
  "task open-review": {
    forms: [["ID", "role?", "native-id?"]],
    group: "project",
    options: TASK_WRITE_OPTIONS,
    summary: "open a pull or merge request for the already-pushed candidate",
  },
  "task link-review": {
    forms: [["ID", "number", "role?", "native-id?"]],
    group: "project",
    options: TASK_LINK_OPTIONS,
    summary: "link an existing exact pull or merge request",
    values: { number: "N" },
  },
  "task merge": {
    forms: [["ID", "role?", "native-id?"]],
    group: "project",
    options: TASK_WRITE_OPTIONS,
    summary: "submit the exact candidate for integration under the configured review policy",
  },
  "task verify": {
    forms: [["ID", "evidence?", "role?", "native-id?"]],
    group: "project",
    options: TASK_VERIFY_OPTIONS,
    summary: "observe the actual merge and verify checks before marking the task landed",
  },
  "task list": {
    forms: [[]],
    group: "project",
    options: TASK_READ_OPTIONS,
    summary: "list the standalone project's tasks",
  },
  "task find": {
    forms: [["DESCRIPTION", "owner?"]],
    group: "project",
    options: TASK_FIND_OPTIONS,
    summary: "find a standalone task by canonical ID or description without writing",
  },
  "task review": {
    forms: [["ID", "head", "base?", "role?", "native-id?", "worker?"]],
    group: "project",
    options: TASK_AI_REVIEW_OPTIONS,
    summary: "review an exact standalone candidate",
    values: { base: "SHA", head: "SHA" },
  },
  "task show": {
    forms: [["ID"]],
    group: "project",
    options: TASK_READ_OPTIONS,
    summary: "show the task, exact candidate and recorded decisions",
  },
  "msg send": {
    forms: [
      ["to", "body-file", "intent?", "id?", "link?", "role?", "native-id?", "worker?"],
      ["to", "body", "intent?", "id?", "link?", "role?", "native-id?", "worker?"],
    ],
    group: "msg",
    options: MSG_SEND_OPTIONS,
    summary: "store a message, then attempt one guarded wake of the recipient",
    values: { id: "UUID" },
  },
  "msg inbox": INBOX,
  "msg done": {
    forms: [
      ["ID", "work?", "superseded-by?", "question?", "evidence?", "role?", "native-id?", "worker?"],
      ["ID", "superseded-by", "also", "work?", "evidence?", "role?", "native-id?", "worker?"],
    ],
    group: "msg",
    options: MSG_DONE_OPTIONS,
    summary:
      "close as handled or superseded, optionally citing the linked user answer as question:ID evidence",
    values: { question: "SAFE_ID" },
  },
  "msg transfer": {
    forms: [["ID", "to", "evidence", "acceptance?", "role?", "native-id?"]],
    group: "msg",
    options: MSG_TRANSFER_OPTIONS,
    summary:
      "transfer a collected original to live canonical work, a pending decision, or a successor",
    values: { acceptance: "MESSAGE_ID", to: "work:REPO:ID|question:ID|message:ID" },
  },
  "msg retain": {
    forms: [
      ["ID", "reason", "next-boundary", "owner?", "evidence?", "role?", "native-id?", "worker?"],
      ["ID", "reason", "until", "owner?", "evidence?", "role?", "native-id?", "worker?"],
      ["ID", "reason", "next-review?", "owner?", "evidence?", "role?", "native-id?", "worker?"],
    ],
    group: "msg",
    options: MSG_RETAIN_OPTIONS,
    summary: "retain your own open message until the next scheduled review by default",
    values: { until: "ISO_TIMESTAMP" },
  },
  "msg status": {
    forms: [["ID"], ["ID", "include-body", "role?", "native-id?", "worker?"]],
    group: "msg",
    options: MSG_STATUS_OPTIONS,
    summary: "read exact message and wake metadata, optionally including the body",
  },
  "msg history": {
    forms: [
      ["role?", "since?", "limit?"],
      ["include-body", "role?", "since?", "limit?"],
    ],
    group: "msg",
    options: MSG_HISTORY_OPTIONS,
    summary: "read message events in order, optionally including bodies",
  },
  "store import": {
    forms: [["approval-ledger", "dry-run?", "native-id?", "worker?"]],
    group: "store",
    options: STORE_IMPORT_OPTIONS,
    summary: "map the approval ledger to work records; --dry-run writes nothing",
    values: { "approval-ledger": "FILE" },
  },
  "store export": {
    forms: [["since", "native-id?", "worker?"]],
    group: "store",
    options: STORE_EXPORT_OPTIONS,
    summary: "list sends, closes and retentions recorded after a time, for rollback re-recording",
  },
  "store rebuild": {
    forms: [["native-id?", "worker?"]],
    group: "store",
    options: STORE_REBUILD_OPTIONS,
    summary: "verify the event hash chain and recreate every projection from the events",
  },
  "store compaction plan": {
    forms: [
      [],
      ["closed-history", "cohort", "cohort-sha256", "restore"],
      ["policy", "restore"],
      ["policy", "preview"],
    ],
    group: "store",
    options: STORE_COMPACTION_PLAN_OPTIONS,
    summary:
      "report filesystem history windows, measured bytes and protected records without writing",
    values: {
      "closed-history": "APPROVAL_REF",
      cohort: "ABSOLUTE_FILE",
      "cohort-sha256": "SHA256",
      policy: "POLICY_ID",
      restore: "ABSOLUTE_DIR",
    },
  },
  "store compaction policy set": {
    forms: [["id", "scope", "window", "min-age-days", "approval", "native-id?"]],
    group: "store",
    options: COMPACTION_POLICY_SET_OPTIONS,
    summary: "record or amend a standing closed-history policy with the user's approval",
    values: {
      approval: "USER_APPROVAL_REF",
      id: "POLICY_ID",
      "min-age-days": "DAYS",
      scope: "all|role:ROLE|app:APP",
      window: "COUNT",
    },
  },
  "store compaction policy revoke": {
    forms: [["id", "approval", "native-id?"]],
    group: "store",
    options: COMPACTION_POLICY_REVOKE_OPTIONS,
    summary: "revoke a standing closed-history policy; later runs refuse",
    values: { approval: "USER_APPROVAL_REF", id: "POLICY_ID" },
  },
  "store compaction policy list": {
    forms: [[]],
    group: "store",
    options: COMPACTION_POLICY_LIST_OPTIONS,
    summary: "list standing closed-history policies by ID",
  },
  "store compaction reserve": {
    forms: [["id", "head-seq", "head-hash", "registry-revision", "native-id?"]],
    group: "store",
    options: COMPACTION_RESERVATION_OPTIONS,
    summary: "reserve the exact filesystem journal head under the writer lock",
    values: {
      "head-hash": "SHA256",
      "head-seq": "SEQ",
      id: "REQUEST_UUID",
      "registry-revision": "REVISION",
    },
  },
  "store compaction cancel": {
    forms: [["id", "nonce", "head-seq", "head-hash", "registry-revision", "native-id?"]],
    group: "store",
    options: COMPACTION_CANCEL_OPTIONS,
    summary: "cancel the exact reservation before the permanent fence",
    values: {
      "head-hash": "SHA256",
      "head-seq": "SEQ",
      id: "REQUEST_UUID",
      nonce: "ACQUISITION_UUID",
      "registry-revision": "REVISION",
    },
  },
  "store compaction prepare": {
    forms: [
      ["restore", "evidence", "receipt", "native-id?"],
      ["closed-history", "cohort", "cohort-sha256", "restore", "evidence", "receipt", "native-id?"],
      ["policy", "restore", "evidence", "receipt", "native-id?"],
    ],
    group: "store",
    options: COMPACTION_PREPARE_OPTIONS,
    summary: "qualify an exact selection at the restore head and write a new external receipt",
    values: {
      "closed-history": "APPROVAL_REF",
      cohort: "ABSOLUTE_FILE",
      "cohort-sha256": "SHA256",
      evidence: "ABSOLUTE_FILE",
      policy: "POLICY_ID",
      receipt: "ABSOLUTE_FILE",
      restore: "ABSOLUTE_DIR",
    },
  },
  "store compaction activate": {
    forms: [
      ["id", "restore", "evidence", "receipt", "approval", "native-id?"],
      [
        "closed-history",
        "cohort",
        "cohort-sha256",
        "id",
        "restore",
        "evidence",
        "receipt",
        "approval",
        "native-id?",
      ],
      ["policy", "id", "restore", "evidence", "receipt", "native-id?"],
    ],
    group: "store",
    options: COMPACTION_ACTIVATE_OPTIONS,
    summary: "select the approved selection as a checkpoint at the live head",
    values: {
      approval: "REF",
      "closed-history": "APPROVAL_REF",
      cohort: "ABSOLUTE_FILE",
      "cohort-sha256": "SHA256",
      evidence: "ABSOLUTE_FILE",
      id: "RECEIPT_ID",
      policy: "POLICY_ID",
      receipt: "ABSOLUTE_FILE",
      restore: "ABSOLUTE_DIR",
    },
  },
  "store compaction archive read": {
    forms: [["receipt", "id", "native-id?"]],
    group: "store",
    options: COMPACTION_ARCHIVE_READ_OPTIONS,
    summary: "verify and read one body from the independent restore bound to an activated archive",
    values: { id: "MESSAGE_ID", receipt: "ABSOLUTE_FILE" },
  },
  "store history prune": {
    forms: [
      ["account-path?", "retire-projections?", "target-bytes?", "native-id?"],
      ["retire-wake-receipt", "native-id?"],
      ["apply", "plan-sha256", "approval", "retire-wake-receipt", "native-id?"],
      [
        "apply",
        "plan-sha256",
        "approval",
        "account-path?",
        "retire-projections?",
        "target-bytes?",
        "native-id?",
      ],
    ],
    group: "store",
    options: HISTORY_PRUNE_OPTIONS,
    summary: "preview or apply an exact forward-only history prune without making a copy",
    values: {
      "account-path": "ABSOLUTE_PATH",
      approval: "REF",
      "plan-sha256": "SHA256",
      "retire-wake-receipt": "UUID",
      "target-bytes": "BYTES",
    },
  },
  "store history reset plan": {
    forms: [["restore", "native-id?"]],
    group: "store",
    options: HISTORY_RESET_PLAN_OPTIONS,
    summary: "replay the proposed forward-only message reset from an independent restore",
    values: { restore: "ABSOLUTE_DIR" },
  },
  "store history reset prepare": {
    forms: [["restore", "plan-sha256", "receipt", "native-id?"]],
    group: "store",
    options: HISTORY_RESET_PREPARE_OPTIONS,
    summary: "write an external receipt for the exact reviewed reset plan",
    values: { "plan-sha256": "SHA256", receipt: "ABSOLUTE_FILE", restore: "ABSOLUTE_DIR" },
  },
  "store history reset activate": {
    forms: [["restore", "receipt", "receipt-sha256", "approval", "native-id?"]],
    group: "store",
    options: HISTORY_RESET_ACTIVATE_OPTIONS,
    summary: "select the approved reset generation at the exact prepared head",
    values: {
      approval: "REF",
      receipt: "ABSOLUTE_FILE",
      "receipt-sha256": "SHA256",
      restore: "ABSOLUTE_DIR",
    },
  },
  "store history reset retire": {
    forms: [
      ["restore", "receipt", "receipt-sha256", "selection", "native-id?"],
      [
        "restore",
        "receipt",
        "receipt-sha256",
        "selection",
        "apply",
        "retirement-sha256",
        "approval",
        "native-id?",
      ],
    ],
    group: "store",
    options: HISTORY_RESET_RETIRE_OPTIONS,
    summary: "verify retired history paths, or remove an explicitly approved exact manifest",
    values: {
      approval: "REF",
      receipt: "ABSOLUTE_FILE",
      "receipt-sha256": "SHA256",
      restore: "ABSOLUTE_DIR",
      "retirement-sha256": "SHA256",
      selection: "ABSOLUTE_FILE",
    },
  },
  "store retire": {
    forms: [["dry-run?"], ["apply", "native-id?", "worker?"]],
    group: "store",
    options: STORE_RETIRE_OPTIONS,
    summary: "preview retirement by default or apply with --apply",
  },
  "question open": {
    forms: [
      [
        "title",
        "id?",
        "work?",
        "option?",
        "message?",
        "depends-on?",
        "role?",
        "native-id?",
        "worker?",
      ],
      [
        "title",
        "id?",
        "work?",
        "option-json",
        "message?",
        "depends-on?",
        "role?",
        "native-id?",
        "worker?",
      ],
    ],
    group: "decisions",
    options: QUESTION_OPEN_OPTIONS,
    summary:
      "record your prompt and choices, optionally linking a collected original for msg done --question",
    values: { message: "UUID" },
  },
  "question answer": {
    forms: [["id", "work?", "text", "by?", "supersedes?", "role?", "native-id?", "worker?"]],
    group: "decisions",
    options: QUESTION_ANSWER_OPTIONS,
    summary:
      "record the answer and close the question; write the decision into the recorded work item, if any",
  },
  "question project": {
    forms: [["id", "work?", "store-only?", "role?", "native-id?", "worker?"]],
    group: "decisions",
    options: QUESTION_PROJECT_OPTIONS,
    summary:
      "link or retry an answer, or permanently keep a linked unnumbered answer in the store only",
  },
  "question cancel": {
    forms: [["id", "reason", "role?", "native-id?", "worker?"]],
    group: "decisions",
    options: QUESTION_CANCEL_OPTIONS,
    summary: "cancel your own pending question",
  },
  // CLEANUP (added 2026-11-25): see `closeLegacyQuestion`.
  "question close-legacy": {
    forms: [["id", "reason", "approval", "role?", "native-id?", "worker?"]],
    group: "decisions",
    options: QUESTION_CLOSE_LEGACY_OPTIONS,
    summary: "close your own pending question opened under Codex, citing the user's approval",
  },
  "question list": {
    forms: [["role?", "state?"]],
    group: "decisions",
    options: QUESTION_LIST_OPTIONS,
    summary: "list questions in opening order",
    values: { state: "pending|answered|cancelled" },
  },
  "hold set": {
    forms: [["id", "scope", "reason", "role?", "native-id?", "worker?"]],
    group: "decisions",
    options: HOLD_SET_OPTIONS,
    summary: "set a hold owned by your role",
    values: { scope: "work:WORK_ID|role|app:ID" },
  },
  "hold policy-set": {
    forms: [["id", "scope", "reason", "approval", "role?", "native-id?"]],
    group: "decisions",
    options: POLICY_HOLD_SET_OPTIONS,
    summary: "record an explicit user policy hold with policy authority",
    values: { scope: "role:ROLE|app:APP|work:REPOSITORY:WORK_ID" },
  },
  "hold policy-release": {
    forms: [["id", "approval", "role?", "native-id?"]],
    group: "decisions",
    options: POLICY_HOLD_RELEASE_OPTIONS,
    summary: "release an exact user policy hold with policy authority",
  },
  "hold release": {
    forms: [["id", "role?", "native-id?", "worker?"]],
    group: "decisions",
    options: HOLD_RELEASE_OPTIONS,
    summary: "release your own hold",
  },
  "hold list": {
    forms: [["role?", "state?"]],
    group: "decisions",
    options: HOLD_LIST_OPTIONS,
    summary: "list holds in setting order",
    values: { state: "active|released" },
  },
  "decision list": {
    forms: [["work?", "role?"]],
    group: "decisions",
    options: DECISION_LIST_OPTIONS,
    summary: "list decision records in recording order",
  },
  "role rename": {
    forms: [
      ["FROM", "TO", "dry-run"],
      ["FROM", "TO", "verify-restored", "evidence", "expect-evidence", "inspect-transfer?"],
      ...[["prepare-mapping"], ["check-mapping", "expect-mapping"]].flatMap((mode) =>
        [
          [],
          ["reports-evidence", "expect-reports"],
          ["supersession", "expect-supersession"],
          ["carry-forward", "expect-carry-forward"],
          ["reports-evidence", "expect-reports", "carry-forward", "expect-carry-forward"],
          ["reports-evidence", "expect-reports", "supersession", "expect-supersession"],
        ].map((extra) => [
          "FROM",
          "TO",
          "verify-restored",
          "evidence",
          "expect-evidence",
          ...mode,
          ...extra,
        ]),
      ),
    ],
    group: "session",
    options: RENAME_OPTIONS,
    summary: "inventory role references, verify a restore or prepare and check a mapping plan",
    values: {
      "carry-forward": "APPROVAL_FILE",
      "expect-carry-forward": "SHA256",
      "check-mapping": "PLAN_DIR",
      evidence: "FILE",
      "expect-evidence": "SHA256",
      "expect-mapping": "SHA256",
      "reports-evidence": "FILE",
      "expect-reports": "SHA256",
      "expect-supersession": "SHA256",
      "inspect-transfer": "MARKER",
      supersession: "APPROVAL_FILE",
      "prepare-mapping": "PLAN_DIR",
      "verify-restored": "DIR",
    },
  },
  "session start": {
    forms: [["native-id?", "worker?"]],
    group: "session",
    options: SESSION_START_OPTIONS,
    summary: "record your session start and print your binding, checkpoint and open counts",
  },
  "handoff open": {
    forms: [["scope", "to", "id?", "native-id?", "worker?"]],
    group: "session",
    options: HANDOFF_OPEN_OPTIONS,
    summary: "open a handoff for selected roles or the full workspace",
    values: { id: "ID", scope: "ROLE|all", to: "claude|codex" },
  },
  "handoff ready": {
    forms: [["id?", "native-id?", "worker?"]],
    group: "session",
    options: HANDOFF_ROLE_OPTIONS,
    summary: "record your role ready from its source binding and set its handoff hold",
  },
  "handoff state": {
    forms: [["STATE", "id", "native-id?", "worker?"]],
    group: "session",
    options: HANDOFF_STATE_OPTIONS,
    summary: "move a handoff to prepared, sent, completed or cancelled",
    values: { id: "ID" },
  },
  "handoff active": {
    forms: [["id?", "native-id?", "worker?"]],
    group: "session",
    options: HANDOFF_ROLE_OPTIONS,
    summary: "record your role active from its target binding and release its handoff hold",
  },
  "handoff show": {
    forms: [["id?"]],
    group: "session",
    options: HANDOFF_SHOW_OPTIONS,
    summary: "print a handoff, else the latest, with per-role times and its holds",
    values: { id: "ID" },
  },
  "request close": {
    forms: [["id", "reason", "work?", "native-id?", "worker?"]],
    group: "request",
    options: REQUEST_CLOSE_OPTIONS,
    summary: "close your own imported request, optionally naming the work item that carries it",
  },
  "claude ready": READY,
  "codex ready": READY,
  "harness doctor": {
    forms: [["app", "role?"], ["role"], []],
    group: "harness",
    options: DOCTOR_OPTIONS,
    summary: "diagnose selected roles or the sole configured role without sending or activating",
  },
  "harness ready": {
    forms: [["app?", "role?"]],
    group: "harness",
    options: SCOPE,
    summary: "probe each selected role's effective harness without sending or activating",
  },
  "harness select": {
    forms: [
      ["harness", "expected-revision", "app", "role?", "native-id?"],
      ["harness", "expected-revision", "role", "native-id?"],
    ],
    group: "harness",
    options: {
      "native-id": CALLER["native-id"],
      ...SCOPE,
      "expected-revision": { type: "string" },
      harness: { type: "string" },
    },
    summary: "atomically select harness overrides for an explicit scope without activating roles",
  },
  "claude channel": {
    forms: [["app?", "conversation?", "poll-seconds?"]],
    group: "harness",
    options: {
      app: SCOPE.app,
      conversation: { type: "string" },
      "poll-seconds": { type: "string" },
    },
    summary:
      "the stdio server the Claude recipient session starts; emits one notification per wake",
  },
  "review deliver": {
    forms: [["app?", "slot"]],
    group: "review",
    options: REVIEW_DELIVER_OPTIONS,
    summary: "deliver one slot for the selected app, sole app or standalone project",
  },
  "review show": {
    forms: [["app?", "slot?"]],
    group: "review",
    options: REVIEW_SHOW_OPTIONS,
    summary: "print a stored review brief's full record: the slot's, else the latest",
  },
  "events ingest": {
    forms: [["app?"]],
    group: "review",
    options: EVENTS_INGEST_OPTIONS,
    summary: "ingest the selected or sole app's runner event log from its cursor",
  },
  status: STATUS_SPEC,
  "work check": {
    forms: [["decisions?"]],
    group: "work",
    options: WORK_CHECK_OPTIONS,
    summary:
      "validate docs/design index tables and docs/work front matter in the --root repository",
  },
  "work report": {
    forms: [[]],
    group: "work",
    options: WORK_OPTIONS,
    summary: "print each work item's milestone",
  },
  "work start": {
    forms: [["ID", "parent?", "dispatch?", "native-id?", "worker?"]],
    group: "work",
    options: WORK_START_OPTIONS,
    summary: "start approved, unheld work as its recorded owner; --parent links a parent item",
    values: { dispatch: "SESSION_OR_CHECKOUT", parent: "REPOSITORY:WORK_ID" },
  },
  "work evidence": {
    forms: [["ID", "stage", "sha", "ref?", "native-id?", "worker?"]],
    group: "work",
    options: WORK_EVIDENCE_OPTIONS,
    summary: "record a stage commit as the work item owner, with an optional reference",
    values: {
      ref: "REF",
      sha: "SHA",
      stage: "implemented|merged|verified|published|deployed",
    },
  },
  "work block": {
    forms: [["ID", "reason", "owner?", "native-id?", "worker?"]],
    group: "work",
    options: WORK_BLOCK_OPTIONS,
    summary: "record your work item blocked, with a reason and an optional role that can clear it",
  },
  "work unblock": {
    forms: [["ID", "native-id?", "worker?"]],
    group: "work",
    options: WORK_WRITE_OPTIONS,
    summary: "clear your work item's open block",
  },
  "work ready": {
    forms: [["ID", "native-id?", "worker?"]],
    group: "work",
    options: WORK_WRITE_OPTIONS,
    summary: "record your started work item ready for integration",
  },
  "work finish": {
    forms: [
      ["ID", "native-id?", "worker?"],
      ["ID", "previous-repository", "native-id?"],
    ],
    group: "work",
    options: WORK_FINISH_OPTIONS,
    summary: "close approved work using evidence or record an existing terminal outcome",
    values: { "previous-repository": "REPOSITORY" },
  },
  "work find": {
    forms: [["DESCRIPTION", "scope?", "owner?"]],
    group: "status",
    options: WORK_FIND_OPTIONS,
    summary: "find shared work by canonical ID or description without writing",
    values: { scope: "all|workspace|app:ID|kit:ID|role:KEY|NAME" },
  },
  "work review": {
    forms: [["ID", "native-id?", "worker?"]],
    group: "work",
    options: WORK_WRITE_OPTIONS,
    summary: "review the exact checkout HEAD for a work item",
  },
  "work show": {
    forms: [["ID"]],
    group: "work",
    options: WORK_READ_OPTIONS,
    summary: "print a work item's owner, work-file status, store record and covering holds",
  },
  "work compact": {
    forms: [[]],
    group: "work",
    options: WORK_OPTIONS,
    summary: "reduce settled work to terminal receipts for synchronization",
  },
  "work migrate": {
    forms: [["archive?"]],
    group: "work",
    options: MIGRATE_OPTIONS,
    summary: "prepare the local work journal offline",
    values: { archive: "FILE" },
  },
  "work sync": {
    forms: [[]],
    group: "work",
    options: WORK_OPTIONS,
    summary: "synchronize the repository work journal on coordination-kit-work",
  },
  "work history": {
    forms: [["ID"]],
    group: "work",
    options: WORK_READ_OPTIONS,
    summary: "print a work item's store events in order",
  },
  graph: {
    forms: [["format?"], ["work", "depth?", "format?"]],
    group: "graph",
    options: GRAPH_OPTIONS,
    summary:
      "print the decision graph or a work item's neighbourhood (defaults to JSON and depth 2)",
    values: { depth: "N", format: "json|dot", work: "[REPOSITORY:]WORK_ID" },
  },
  "graph why": {
    forms: [["decision"]],
    group: "graph",
    options: GRAPH_WHY_OPTIONS,
    summary: "print a decision's supersedes chain with each item's approval reference",
    values: { decision: "[REPOSITORY:]WORK_ID/Dn" },
  },
} as const satisfies Readonly<Record<string, GroupedSpec>>;
/* eslint-enable sort-keys */
export type Command = keyof typeof SPECS;

/** Render the ID before any other positional argument, including handoff state. */
export function synopsis(command: Command): string[] {
  const spec: CommandSpec = SPECS[command];
  if (spec.options.id === undefined) {
    return formSynopsis(VALUES, command, spec);
  }
  const id = spec.values?.id ?? VALUES.id!;
  return spec.forms.map((form) => {
    const subject = form.includes("id?") ? `[${id}]` : id;
    const rest = form.filter((token) => token !== "id" && token !== "id?");
    return formSynopsis(VALUES, `${command} ${subject}`, { ...spec, forms: [rest] })[0]!;
  });
}

/** The usage line a command prints with a usage error. */
export function commandUsage(command: Command): string {
  return usageText(BINARY, synopsis(command));
}
