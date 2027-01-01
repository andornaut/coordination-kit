// Every command's options: the one source for argument parsing and for the help text, so a flag a
// command accepts always appears in exact-command help.
import { type CommandSpec, formSynopsis } from "../core/cli/usage.ts";
import { EFFORTS } from "../core/configuration/launch.ts";
import { HARNESSES } from "../registry/schema.ts";
import { QUESTION_STATES } from "../store/decisions/questions.ts";
import { HISTORY_LIMIT } from "../store/messages/messages.ts";
import { HARNESS_OPTIONS } from "./args.ts";
import { RELAY_HARNESSES } from "./harness/extension.ts";
import { INSTRUCTIONS, NAMES } from "./instructions.ts";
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
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  before: "DATE",
  body: "TEXT",
  "body-file": "FILE",
  from: "ADDRESS",
  harness: "HARNESS",
  id: "ID",
  key: "KEY",
  limit: "N",
  link: "KIND:ID",
  match: "TEXT",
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
  work: "WORK",
};
/** What the placeholders of a usage line mean. A note of the command for the same one replaces it. */
const TERMS: readonly (readonly [form: RegExp, note: string])[] = [
  [/\bADDRESS\.\.\./u, "ADDRESS: PROJECT, for all its roles, or PROJECT/ROLE."],
  [/\bADDRESS\b(?!\.\.\.)/u, "ADDRESS: PROJECT/ROLE, or PROJECT for its default role."],
  [
    /\bWORK\b/u,
    "WORK: [PROJECT:]ID, such as ck-0001; PROJECT is by default that of the working directory.",
  ],
  [/\bHARNESS\b/u, `HARNESS: ${HARNESSES.join(", ")}.`],
  [/\bDATE\b/u, "DATE: a date, read as midnight UTC, or a timestamp with a timezone."],
  [/\bFILE\b/u, "FILE: a path, or - for standard input."],
];
const SEND_FORM = ["from?", "key?", "body|body-file", "link?", "fyi?"] as const;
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
    notes: [
      "The repository becomes the first project. Its ID and short name come from the directory's name " +
        "unless --project and --short give them.",
      "--role: give it at least twice, to name the project's roles.",
      "Where package.json names Coordination Kit, a newer copy than the installed one installs itself.",
    ],
    options: INIT_OPTIONS,
    summary: "Make this repository a workspace, or refresh and upgrade it.",
    values: { project: "ID", name: "NAME", short: "SHORT" },
  },
  status: {
    forms: [["[ADDRESS...]"]],
    notes: [
      "It reports pending questions, unread messages, sessions, the delivery runner, and what is live, in " +
        "progress and next.",
    ],
    options: {},
    summary: "Show what needs attention, runs and is in progress.",
  },
  check: {
    forms: [["[PROJECT...]"]],
    notes: [
      "Without PROJECT it also checks the launch settings, and Delivery Kit when delivery is configured.",
    ],
    options: {},
    summary: "Validate work files, role instructions and remotes.",
  },
  "workspace move": {
    forms: [["PATH"]],
    notes: [
      "PATH: the checkout of a project of the workspace, or a new or empty folder.",
      "The store, the configuration and the kit move too. No session of the workspace may run.",
      "The old folder stays as a project when it was one.",
      "Run it again to finish an interrupted move.",
    ],
    options: {},
    summary: "Move this workspace to another folder.",
  },
  "project add": {
    forms: [["PATH...", "project?", "name?", "short?", "role?"], ["PATH...", "move"], ["from"]],
    notes: [
      "PATH: the top of a primary Git checkout, or with --from the folder of a workspace.",
      "The project ID and short name come from the directory's name unless --project and --short give " +
        "them. The options need a single PATH.",
      "--role: give it at least twice, to name the project's roles.",
      "--move: bring the projects over from the workspace that has them, with their roles, sessions, open " +
        "questions, unread messages and work in progress. No session of theirs may run.",
      "--from: bring over every project of that workspace in the same way.",
    ],
    options: PROJECT_ADD_OPTIONS,
    summary: "Add projects to the workspace.",
    values: { project: "ID", name: "NAME", short: "SHORT", from: "PATH" },
  },
  "project rename": {
    forms: [["PROJECT", "NEW"]],
    notes: [
      "It changes the configuration, the registry, the store's history and the instructions file.",
    ],
    options: {},
    summary: "Rename a project.",
  },
  "project remove": {
    forms: [["PROJECT"]],
    notes: [
      "The project may have no running session and no started work.",
      "Its store history stays, and the command lists what it leaves open.",
    ],
    options: {},
    summary: "Remove a project from the configuration and the registry.",
  },
  "role add": {
    forms: [["PROJECT/NEW"]],
    notes: [
      "The only role of a project takes the role name it had before, else PROJECT/main, in the " +
        "configuration, the registry and the store's history.",
      "Roles without instructions get a file to fill in.",
    ],
    options: {},
    summary: "Add a role to a project.",
  },
  "role remove": {
    forms: [["PROJECT/ROLE"]],
    notes: [
      "The role may have no running session and no started work.",
      "Its store history and instructions file stay, and the command lists what it leaves open.",
      "Its work files go to the default role. One remaining role becomes PROJECT.",
    ],
    options: {},
    summary: "Remove a role from a project with several.",
  },
  "role rename": {
    forms: [["PROJECT/OLD", "PROJECT/NEW"]],
    notes: [
      "It changes the configuration, the registry, the store's history, the project's work files and the " +
        "instructions file.",
    ],
    options: {},
    summary: "Rename a role of a project.",
  },
  "session join": {
    forms: [["[ADDRESS]"], ["ADDRESS", "harness", "conversation"]],
    notes: [
      "For a session that you opened yourself: session start joins those it starts.",
      "A role has one session per harness. Without ADDRESS the session resumes its membership.",
      "It records the start and prints the rules for the session's work.",
      "--harness and --conversation: join another session than this one.",
    ],
    options: JOIN_OPTIONS,
    summary: "Join this session to a role.",
    values: { conversation: "ID" },
  },
  "session remove": {
    forms: [[], ["ADDRESS", "harness?"]],
    notes: ["--harness: which session, when the role has several."],
    options: HARNESS_OPTIONS,
    summary: "Remove this session, or the one at ADDRESS, from its role.",
  },
  "session list": {
    forms: [["[ADDRESS...]", "harness?"]],
    notes: ["--harness: only the sessions of that harness.", "It needs no session."],
    options: HARNESS_OPTIONS,
    summary: "List roles with their sessions, and which session leads.",
  },
  "session lead": {
    forms: [["ADDRESS...", "harness"]],
    notes: [
      "It changes the lead in every role named, or in none when one has no session of the harness.",
      "It starts and stops nothing: the former lead runs until session stop ADDRESS --harness OLD.",
    ],
    options: HARNESS_OPTIONS,
    summary: "Make the session of a harness the lead of its role.",
  },
  "session start": {
    forms: [
      ["[ADDRESS...]", "trust?"],
      ["[ADDRESS...]", "harness", "lead?", "model?", "effort?", "trust?"],
      ["ADDRESS", "harness", "task|task-file", "model?", "effort?", "trust?"],
      ["ADDRESS", "harness", "work", "reassign?", "model?", "effort?", "trust?"],
    ],
    notes: [
      "ADDRESS: PROJECT, for all its roles, or PROJECT/ROLE. With --task and --work, PROJECT means its " +
        "default role. Without ADDRESS it starts every role, and a managed delivery runner.",
      `HARNESS: ${HARNESSES.join(", ")}; not vibe with --task and --work.`,
      "WORK: [PROJECT:]ID, such as ck-0001; PROJECT is by default that of ADDRESS.",
      "It resumes the conversations of stopped sessions and keeps those that run.",
      "It first updates the harnesses that it launches, except Pi Roam, unless the user configuration turns " +
        "autoUpdate off.",
      "--harness: only its sessions; a role that has none gets one.",
      "--lead: make those the leads. A former lead runs until session stop [ADDRESS...] --harness OLD.",
      "--model, --effort: for the sessions that it creates.",
      "--trust: agree that the harness trusts a directory.",
      "--task, --task-file: a one-off task of the role, in a session of its own at ADDRESS/task-N, beside " +
        "any others. msg close of the task ends it.",
      "--work: such a session for an open item of the role, at ADDRESS/WORK_ID. It ends once the item is " +
        "closed, dropped or given to another session.",
      "--reassign: take the item from a session that runs.",
    ],
    options: START_OPTIONS,
    summary: "Start or resume the sessions of roles, or run a one-off task or work item.",
    values: {
      effort: EFFORTS.join("|"),
      model: "MODEL",
      task: "TEXT",
      "task-file": "FILE",
      trust: "PATH",
    },
  },
  "session stop": {
    forms: STOP_FORMS,
    notes: [
      "It waits up to 10 minutes for each session to be idle, and leaves one that stays busy running.",
      "--now: do not wait; interrupt a turn.",
      "--all: end all or none, pause wakes and stop a managed delivery runner.",
      "It also removes one-off sessions whose task or work item is finished.",
      "A session that stops itself is stopped by a process of its own.",
    ],
    options: STOP_OPTIONS,
    summary: "End sessions, keeping their conversations.",
  },
  "session restart": {
    forms: STOP_FORMS,
    notes: [
      "It waits up to 10 minutes for each session to be idle, and leaves one that stays busy running.",
      "--now: do not wait; interrupt a turn.",
    ],
    options: STOP_OPTIONS,
    summary: "Stop sessions and start the same ones.",
  },
  "session regroup": {
    forms: SELECT_FORMS,
    notes: [
      "It restarts nothing. It waits up to 10 minutes for each session to be idle, and skips one that " +
        "stays busy.",
      "Sessions of the other harnesses stay as they are.",
    ],
    options: REGROUP_OPTIONS,
    summary: "Put live sessions under their repository in the Claude or Codex app.",
  },
  "session instruct": {
    forms: SELECT_FORMS,
    options: INSTRUCT_OPTIONS,
    summary: "Send live sessions their startup instructions, or what changed in them.",
  },
  "session observe": {
    forms: [["pane"]],
    notes: ["The hook of the pane runs it, after the title changed."],
    options: OBSERVE_OPTIONS,
    summary: "Record the thread that a reset started in the Codex session of a tmux pane.",
    values: { pane: "%ID" },
  },
  "msg send": {
    forms: [
      ["to=ADDRESS", "harness?", ...SEND_FORM],
      ["to=PROJECT:WORK_ID", ...SEND_FORM],
    ],
    notes: [
      "The sender is your role, the operator, or the one that --from names.",
      "--to: an address of any workspace on this machine, or the role or session that has the item.",
      "--harness: the role's session on that harness, instead of its lead.",
      "--key: the same key from the same sender is stored once.",
      "--fyi: for information only. It wakes nobody and closes when read.",
    ],
    options: MSG_SEND_OPTIONS,
    summary: "Store a message to a role, a session or an item, and wake its recipient.",
    values: { to: "ADDRESS|PROJECT:WORK_ID" },
  },
  "msg list": {
    forms: [["peek?"]],
    notes: [
      "It also lists the role's other open messages. Those for information only are closed when read.",
      "Close each other message with msg close once it is handled.",
      "--peek: list the messages without taking them.",
    ],
    options: MSG_LIST_OPTIONS,
    summary: "Take the messages offered to your session, and print them.",
  },
  "msg show": {
    forms: [["ID"]],
    notes: ["It records nothing."],
    options: {},
    summary: "Print one message with its body, its state and its latest wake.",
  },
  "msg close": {
    forms: [["ID..."]],
    notes: [
      "It closes all or none.",
      "Closing the one-off task of a session also ends the session.",
    ],
    options: {},
    summary: "Close messages as handled.",
  },
  "msg history": {
    forms: [["[ADDRESS...]", "since?", "limit?"]],
    notes: [`--limit: the newest N events, ${HISTORY_LIMIT} by default.`],
    options: MSG_HISTORY_OPTIONS,
    summary: "List who sent, took and closed messages, without their bodies.",
  },
  "question open": {
    forms: [["id?", "text|text-file", "work?", "option?"]],
    options: QUESTION_OPEN_OPTIONS,
    summary: "Record a question of your role to the user, with its choices.",
  },
  "question answer": {
    forms: [["id", "work?", "text|text-file"]],
    notes: ["It closes the question and prints the decision line for the answer's work file."],
    options: QUESTION_ANSWER_OPTIONS,
    summary: "Record the user's exact answer.",
  },
  "question cancel": {
    forms: [["id", "reason"]],
    options: QUESTION_CANCEL_OPTIONS,
    summary: "Cancel a pending question.",
  },
  "question list": {
    forms: [["[ADDRESS...]", "state?"]],
    notes: ["--state: pending by default."],
    options: QUESTION_LIST_OPTIONS,
    summary: "List questions in opening order, each answered one with its answer.",
    values: { state: QUESTION_STATES.join("|") },
  },
  "instructions list": {
    forms: [[]],
    options: {},
    summary: "List the instructions for agents, one line each.",
  },
  "instructions show": {
    forms: [["NAME"]],
    notes: [
      ...NAMES.map((name) => `${name}: ${INSTRUCTIONS[name].summary}`),
      "It needs no session.",
    ],
    options: {},
    summary: "Print one of the instructions for agents.",
    values: { NAME: NAMES.join("|") },
  },
  "work list": {
    forms: [
      ["[PROJECT...]", "match?", "state?"],
      ["[PROJECT...]", "match?", "state=closed", "since"],
    ],
    notes: [
      "It lists the items of every project, or of those named.",
      "--match: the items whose ID or title matches, open or closed without --state.",
      "--state: open by default.",
      "--since: only the items closed since then.",
    ],
    options: WORK_LIST_OPTIONS,
    summary: "List work items with their milestones.",
    values: { state: "open|closed" },
  },
  "work show": {
    forms: [["WORK"]],
    notes: ["It prints the work file, owner, state, store record, assignee, branch and worktree."],
    options: {},
    summary: "Print a work item.",
  },
  "work history": {
    forms: [["WORK"]],
    notes: ["It also works once the work file is deleted."],
    options: {},
    summary: "Print a work item's store events in order.",
  },
  "work new": {
    forms: [
      ["[WORK]", "title", "scope|scope-file", "role?", "approved?", "plan?", "review?", "pr?"],
    ],
    notes: [
      "WORK: [PROJECT:]PREFIX-NNNN. PROJECT: alone, or nothing, takes the next free ID.",
      "The item exists once the file is committed on the branch that this prints.",
      "--scope-file: the scope can then have paragraphs and lists.",
      "--approved: the approval, which makes the item approved instead of proposed.",
      "--plan: the user approves a plan before the item is built.",
      "--review: the item needs a passing review before it closes.",
      "--pr: write the file in a new worktree, on a branch named after the item, which a person merges " +
        "through a pull request on GitHub.",
    ],
    options: WORK_NEW_OPTIONS,
    summary: "Write the work file of a new item, without committing it.",
    values: { approved: "TEXT", scope: "TEXT" },
  },
  "work take": {
    forms: [["WORK", "parent?", "harness?", "reassign?"]],
    notes: [
      "The first take starts the item, and approves a proposed one.",
      "From a plain shell it assigns the item to the session of its role; --harness says which of several.",
      "--parent: the item that this one is a part of.",
      "--reassign: take the item from a session that runs.",
    ],
    options: WORK_TAKE_OPTIONS,
    summary: "Assign an open item to the calling session.",
    values: { parent: "WORK" },
  },
  "work drop": {
    forms: [["WORK"]],
    options: {},
    summary: "Give up an item that the calling session has.",
  },
  "work block": {
    forms: [["WORK", "reason", "owner?"]],
    notes: ["--owner: the role that can clear the block."],
    options: WORK_BLOCK_OPTIONS,
    summary: "Record that an item waits for something.",
  },
  "work unblock": {
    forms: [["WORK"]],
    options: {},
    summary: "Clear the open block of an item.",
  },
  "work review": {
    forms: [["WORK"]],
    notes: [
      "A fresh agent of the harness that the review settings name does the review.",
      "An item that needs a review closes only after a pass.",
      "It exits 1 when changes are required.",
    ],
    options: {},
    summary: "Have the committed change of an item reviewed, and record the verdict.",
  },
  "work close": {
    forms: [["WORK", "ci-timeout?", "unreviewed?"]],
    notes: [
      "A done item closes once its released commit is pushed and its CI passed, or had no runs for 120 " +
        "seconds. A cancelled or superseded one closes at once.",
      "A one-off session of the item then ends.",
      "--unreviewed: for the user in a plain shell, to close it without the review that it needs.",
    ],
    options: WORK_CLOSE_OPTIONS,
    summary: "Close an item as its work file on the default branch says.",
    values: { "ci-timeout": "DURATION", unreviewed: "REASON" },
  },
  "work sync": {
    forms: [["[PROJECT]", "resolve?"]],
    notes: [
      "It uses the journal branch of the project's checkout.",
      "--resolve: settle a conflict with the local or the published item.",
    ],
    options: WORK_SYNC_OPTIONS,
    summary: "Synchronize a project's work journal through Git.",
    values: { resolve: "ID=local|published" },
  },
  "summary start": {
    forms: [["[PROJECT]", "before|limit"]],
    notes: [
      "It prints instructions to consolidate the files into docs/summaries.",
      "--before: those that closed before then.",
      "--limit: the first N to close.",
    ],
    options: SUMMARY_START_OPTIONS,
    summary: "List closed work files to summarize.",
    values: { limit: "N" },
  },
  "summary close": {
    forms: [["[PROJECT]", "uncited?"]],
    notes: [
      "It deletes the links to those files too, and commits nothing.",
      "--uncited: confirm IDs that no summary cites.",
    ],
    options: SUMMARY_CLOSE_OPTIONS,
    summary: "Check the summaries, write their index and delete the work files they cover.",
    values: { uncited: "IDS" },
  },
  "store verify": {
    forms: [[]],
    notes: ["It prints the event count and head, and writes nothing."],
    options: {},
    summary: "Verify the event hash chain.",
  },
  "store prune": {
    forms: [["before?"]],
    notes: ["--before: also keep the records that ended at or after then."],
    options: STORE_PRUNE_OPTIONS,
    summary: "Replace the journal with the events of open records.",
  },
  "wake pause": {
    forms: [[]],
    notes: ["It returns once every wake in progress has finished."],
    options: {},
    summary: "Pause the wakes of the workspace.",
  },
  "wake resume": {
    forms: [[]],
    options: {},
    summary: "Resume wakes, and wake the sessions that have messages waiting.",
  },
  "wake next": {
    forms: [["harness", "conversation", "client", "from?", "hold-in?"]],
    notes: [
      "HARNESS: claude, pi or pi-roam.",
      "It reads the last state as JSON from stdin, and prints the wakes to announce and the files to watch.",
    ],
    options: {
      client: { type: "string" },
      conversation: { type: "string" },
      from: { multiple: true, type: "string" },
      harness: { type: "string" },
      "hold-in": { multiple: true, type: "string" },
    },
    summary: "What the wake service runs for a session.",
    values: {
      client: "PID",
      conversation: "ID",
      from: "ID",
      "hold-in": "DIR",
    },
  },
  "service show": {
    forms: [[]],
    notes: ["It exits 1 when the service does not serve this kit."],
    options: {},
    summary: "Show whether the user's wake service runs, its version and its protocol.",
  },
  "service unit": {
    forms: [[]],
    notes: ["The unit runs the wake service with this copy of the kit."],
    options: {},
    summary: "Print a systemd user unit, or on macOS a launchd agent.",
  },
  "service run": {
    forms: [[]],
    notes: ["One runs per user."],
    options: {},
    summary: "Wake the sessions of every workspace until it is stopped.",
  },
  "completion bash": {
    forms: [[]],
    notes: [
      "It completes commands, options and the names of the workspace.",
      "Source the script in ~/.bashrc.",
    ],
    options: {},
    summary: "Print the completion script for bash.",
  },
  "completion suggest": {
    forms: [["[WORD...]"]],
    notes: [
      "WORD: after --, the words before the cursor, of which the last is the one to complete.",
      "It prints one suggestion per line, or <FILE> for file names, and only reads.",
    ],
    options: {},
    summary: "What the bash script runs on each Tab.",
  },
  "harness extension": {
    forms: [["HARNESS"]],
    notes: ["It is the extension file of pi, or the plugin folder of pi-roam."],
    options: {},
    summary: "Print the absolute path of what a harness loads.",
    values: { HARNESS: RELAY_HARNESSES.join("|") },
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

/** What the help of a command prints below its summary: what the placeholders mean, then its notes. */
export function notesOf(command: Command): string[] {
  const { notes = [] }: CommandSpec = SPECS[command];
  const usage = synopsis(command).join("\n");
  const terms = TERMS.filter(([form]) => form.test(usage)).map(([, term]) => {
    const label = term.slice(0, term.indexOf(":") + 1);
    return notes.find((note) => note.startsWith(label)) ?? term;
  });
  return [...new Set([...terms, ...notes])];
}
