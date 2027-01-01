// The text forms of the role, session and project commands.
import { isOneOff, sessionArgs, sessionLabel } from "../core/address.ts";
import type { Rendered } from "../core/cli/io.ts";
import { counted, nextLine, problemLine, textOf, titled } from "../core/cli/text.ts";
import type { LaunchProblem } from "../launch/index.ts";
import type { JoinOutput, LeadOutput, SessionRemoveOutput } from "../store/sessions/service.ts";
import type { Asked } from "./args.ts";
import type { MoveOutput } from "./move.ts";
import type { Entry, RemoveOutput } from "./remove.ts";
import type { RenameOutput } from "./rename.ts";
import type { RoleAddOutput } from "./roleAdd.ts";
import type { RoleRemoveOutput } from "./roleRemove.ts";
import type { SessionList } from "./sessionList.ts";
import { type SessionLookup, shownSession } from "./sessionLookup.ts";
import { fileLine, nextSteps } from "./setup/initText.ts";
import type { WorkspaceMoveOutput } from "./workspaceMove.ts";

/** What `session join` prints. */
export interface SessionJoinOutput extends JoinOutput {
  /** The rules for its work, for the session that joins itself. */
  readonly instructions?: string;
  /** Why a Pi Roam session may get no wakes. */
  readonly warning?: string;
}

/** What `session remove` prints. */
export interface SessionRemoval extends SessionRemoveOutput {
  /** Why the conversation of a one-off session was not archived. */
  readonly warnings: readonly LaunchProblem[];
}

export function joinText(result: SessionJoinOutput, find: SessionLookup): Rendered {
  const {
    address,
    cleared,
    counts,
    instructions,
    items,
    joined,
    lost,
    next,
    replaced,
    session,
    warning,
  } = result;
  const open = [
    ...(counts.messages === 0 ? [] : [counted(counts.messages, "message")]),
    ...(counts.questions === 0 ? [] : [counted(counts.questions, "pending question")]),
  ];
  const place = `${session.harness} session${session.lead ? ", the lead" : ""}`;
  const out = textOf([
    `${joined ? "Joined" : "Already a member of"} ${address} as its ${place}`,
    ...(cleared === undefined ? [] : ["The session continues after /clear"]),
    ...(replaced === undefined
      ? []
      : [
          `It replaces the earlier ${session.harness} conversation and keeps its messages and items`,
        ]),
    ...(open.length === 0 ? [] : [`Waiting: ${open.join(", ")}`]),
    ...(items.length === 0 ? [] : [`Your work items: ${items.join(", ")}`]),
    ...lost.map((entry) => `${shownSession(find, entry.session)} took over ${entry.item}`),
    ...nextLine(next),
    ...(instructions === undefined
      ? []
      : ["", "For agents:", ...instructions.trimEnd().split("\n")]),
  ]);
  return { err: warning === undefined ? "" : `warning: ${address}: ${warning}\n`, out };
}

export function sessionRemoveText(removed: SessionRemoval, find: SessionLookup): Rendered {
  const { lead, warnings } = removed;
  return {
    err: textOf(
      warnings.map(({ code, message, subject }) =>
        problemLine("warning", subject ?? "", message, code),
      ),
    ),
    out: textOf([
      `Removed the session ${sessionLabel(removed)}`,
      lead === null ? "The role has no sessions now" : `The lead is ${shownSession(find, lead)}`,
    ]),
  };
}

/** The text of `session lead`, and of what `session start --lead` did to the leads. */
export function leadText({ leads }: Pick<LeadOutput, "leads">): string {
  return textOf(
    leads.flatMap(({ address, harness, previousHarness }) => {
      const lead = sessionLabel({ address, harness });
      if (harness === previousHarness) {
        return [`${lead} already leads the role`];
      }
      const previous = { address, harness: previousHarness };
      return [
        `${lead} now leads the role instead of ${sessionLabel(previous)}`,
        `If ${sessionLabel(previous)} runs, it keeps running; to stop it: session stop ${sessionArgs(previous)}`,
      ];
    }),
  );
}

export function sessionListText(
  { roles }: SessionList,
  _find: SessionLookup,
  { about, values: { harness } }: Asked,
): string {
  const count = counted(roles.filter(({ address }) => !isOneOff(address)).length, "role");
  return textOf([
    titled(harness === undefined ? count : `${count} with a ${String(harness)} session`, about),
    ...roles.map(({ address, default: isDefault, sessions }) => {
      const members = sessions.map(({ harness, lead }) => `${harness}${lead ? " (lead)" : ""}`);
      return `- ${address}${isDefault ? ", default" : ""}: ${
        members.length === 0 ? "no sessions" : members.join(", ")
      }`;
    }),
  ]);
}

export function renameText(result: RenameOutput): string {
  const { commit, from, instructions, kind, next, resumed, short, to, warnings, workFiles } =
    result;
  return textOf([
    `${resumed ? "Finished renaming" : "Renamed"} ${kind} ${from} to ${to}`,
    ...(short === null ? [] : [`The short name ${short.from} is now ${short.to}`]),
    ...workFiles.map((path) => `Updated ${path}`),
    ...(instructions === null
      ? []
      : [
          `${instructions.action === "copy" ? "Copied" : "Moved"} ${instructions.from} to ${instructions.to}`,
        ]),
    ...warnings.map(({ message }) => `Warning: ${message}`),
    ...nextSteps(commit, next),
  ]);
}

export function roleAddText(result: RoleAddOutput): string {
  const { address, commit, files, next, renamed, resumed } = result;
  return textOf([
    `${resumed ? "Finished adding" : "Added"} role ${address}`,
    ...(renamed === null ? [] : [`Role ${renamed.from} is now ${renamed.to}`]),
    ...files.map(fileLine),
    ...nextSteps(commit, next),
  ]);
}

/** What to commit after a move, the removed configuration included. */
export const moveCommit = ({ config, copied, removedConfig }: MoveOutput): string[] => [
  ...config,
  ...copied,
  ...(removedConfig === null ? [] : [removedConfig]),
];

export function moveText(result: MoveOutput, find: SessionLookup): string {
  const { config, copied, from, history, projects, sessions, workspace: to } = result;
  const { messages, next, questions, removedConfig, resumed, unavailable, work } = result;
  const names = projects.map(({ project }) => project).join(", ");
  return textOf([
    `${resumed ? "Finished moving" : "Moved"} ${names} from ${from} to ${to}`,
    ...(sessions.length === 0
      ? []
      : [`Sessions: ${sessions.map((name) => shownSession(find, name, to)).join(", ")}`]),
    ...(messages.length === 0 ? [] : [`Unread messages: ${messages.join(", ")}`]),
    ...(questions.length === 0 ? [] : [`Pending questions: ${questions.join(", ")}`]),
    ...(work.length === 0 ? [] : [`Work in progress: ${work.join(", ")}`]),
    ...copied.map((path) => `Copied ${path}`),
    ...unavailable.map((project) => `No exclude lines for ${project}: its checkout cannot be read`),
    `Older history stays in ${from}: ${history}`,
    ...next.map((command) => `Next: ${command}`),
    ...nextSteps([
      ...config,
      ...copied,
      ...(removedConfig === null ? [] : [`the removal of ${removedConfig}`]),
    ]),
  ]);
}

export function workspaceMoveText(result: WorkspaceMoveOutput): string {
  const { commit, coordinator, copied, deliveryState, from, ignore, kit } = result;
  const { next, project, removedConfig, resumed, retired, unavailable, warnings, workspace } =
    result;
  return textOf([
    `${resumed ? "Finished moving" : "Moved"} the workspace from ${from} to ${workspace}`,
    ...(kit === null ? [] : [`Installed coordination-kit ${kit}`]),
    ...copied.map((path) => `Copied ${path}`),
    ...unavailable.map((id) => `No exclude lines for ${id}: its checkout cannot be read`),
    ...(project === null ? [] : [`${from} is the project ${project} of the workspace now`]),
    ...(project === null || project !== coordinator
      ? []
      : [
          `${project} stays the coordinator: project remove refuses it until coordinator names another project`,
        ]),
    `The old state is in ${retired}: delete it when you no longer want it`,
    ...(deliveryState === "moved" ? ["Delivery Kit moved its state"] : []),
    ...(deliveryState === "stayed"
      ? [
          `Delivery Kit did not move its state, which stays in ${from}/.delivery-kit:`,
          "  a paused project can deliver again, and pending deployments and notices are not taken up.",
          "  Before you start sessions, pause those projects again, or install both kits there and run",
          `  delivery-kit workspace move ${workspace} --workspace ${from}`,
        ]
      : []),
    ...warnings.map(({ message }) => `Warning: ${message}`),
    ...(ignore.length === 0 ? [] : [`Add ${ignore.join(" and ")} to ${workspace}/.gitignore`]),
    ...nextSteps([...commit, `the removal of ${removedConfig}`], next),
  ]);
}

const openLines = (open: readonly Entry[]): string[] =>
  open.length === 0
    ? []
    : [
        "Still open, with the command that settles each:",
        ...open.map(({ id, kind, settle }) => `- ${kind} ${id}: ${settle}`),
      ];

export function roleRemoveText(result: RoleRemoveOutput): string {
  const { address, commit, instructions, open, renamed, resumed, workFiles } = result;
  return textOf([
    `${resumed ? "Finished removing" : "Removed"} role ${address}`,
    ...(renamed === null ? [] : [`Role ${renamed.from} is now ${renamed.to}`]),
    ...instructions.map((path) => `Kept ${path}, which no role reads now`),
    ...workFiles.map((path) => `Updated ${path}`),
    ...openLines(open),
    ...nextSteps(commit),
  ]);
}

export function removeText({ config, next, open, project }: RemoveOutput): string {
  return textOf([`Removed project ${project}`, ...openLines(open), ...nextSteps([config], next)]);
}
