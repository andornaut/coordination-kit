// The text forms of the role, session and project commands.
import { counted, nextLine, textOf } from "../core/cli/text.ts";
import type {
  JoinOutput,
  LeadOutput,
  SessionRemoveOutput,
  storeVibeEnd,
} from "../store/sessions/service.ts";
import type { MoveOutput } from "./move.ts";
import type { Entry, RemoveOutput } from "./remove.ts";
import type { RenameOutput } from "./rename.ts";
import type { RoleAddOutput } from "./roleAdd.ts";
import type { RoleRemoveOutput } from "./roleRemove.ts";
import type { SessionList } from "./sessionList.ts";
import { fileLine, nextSteps } from "./setup/initText.ts";

export function joinText(result: JoinOutput & { readonly instructions?: string }): string {
  const { address, cleared, counts, instructions, items, joined, lost, next, replaced, session } =
    result;
  const open = [
    ...(counts.messages === 0 ? [] : [counted(counts.messages, "message")]),
    ...(counts.questions === 0 ? [] : [counted(counts.questions, "pending question")]),
  ];
  return textOf([
    `${joined ? "Joined" : "Already a member of"} ${address} as ${session.name}${session.lead ? ", its lead" : ""}`,
    ...(cleared === undefined ? [] : ["The session continues after /clear"]),
    ...(replaced === undefined
      ? []
      : [
          `It replaces the earlier ${session.harness} conversation and keeps its messages and items`,
        ]),
    ...(open.length === 0 ? [] : [`Waiting: ${open.join(", ")}`]),
    ...(items.length === 0 ? [] : [`Your work items: ${items.join(", ")}`]),
    ...lost.map((entry) => `${entry.session} took over ${entry.item}`),
    ...nextLine(next),
    ...(instructions === undefined
      ? []
      : ["", "For agents:", ...instructions.trimEnd().split("\n")]),
  ]);
}

export function sessionRemoveText({ address, lead, session }: SessionRemoveOutput): string {
  return textOf([
    `Removed session ${session} from ${address}`,
    lead === null ? "The role has no sessions now" : `The role's lead is ${lead}`,
  ]);
}

/** The text of `session lead`, and of what `session start --lead` did to the leads. */
export function leadText({ leads }: Pick<LeadOutput, "leads">): string {
  return textOf(
    leads.flatMap(({ address, harness, lead, previous, previousHarness }) =>
      lead === previous
        ? [`${lead} (${harness}) already leads ${address}`]
        : [
            `${lead} (${harness}) now leads ${address} instead of ${previous}`,
            `If ${previous} runs, it keeps running; to stop it: session stop ${address} --harness ${previousHarness}`,
          ],
    ),
  );
}

export function endText({ address, retired }: ReturnType<typeof storeVibeEnd>): string {
  return retired
    ? `Ended the Vibe session of ${address}\n`
    : `Nothing to end: the conversation is not the active Vibe session of ${address}\n`;
}

export function sessionListText({ roles }: SessionList): string {
  return textOf([
    counted(roles.length, "role"),
    ...roles.map(({ address, default: isDefault, sessions }) => {
      const members = sessions.map(
        ({ harness, lead, name }) => `${name} (${harness}${lead ? ", lead" : ""})`,
      );
      return `- ${address}${isDefault ? ", default" : ""}: ${
        members.length === 0 ? "no sessions" : members.join(", ")
      }`;
    }),
  ]);
}

export function renameText(result: RenameOutput): string {
  const { commit, files, from, instructions, kind, resumed, sessions, to, workFiles } = result;
  return textOf([
    `${resumed ? "Finished renaming" : "Renamed"} ${kind} ${from} to ${to}`,
    ...sessions.map((session) => `Session ${session.from} is now ${session.to}`),
    ...workFiles.map((path) => `Updated ${path}`),
    ...(instructions === null
      ? []
      : [
          `${instructions.action === "copy" ? "Copied" : "Moved"} ${instructions.from} to ${instructions.to}`,
        ]),
    ...files.map(fileLine),
    ...nextSteps(commit),
  ]);
}

export function roleAddText(result: RoleAddOutput): string {
  const { address, commit, files, next, renamed, resumed } = result;
  return textOf([
    `${resumed ? "Finished adding" : "Added"} role ${address}`,
    ...(renamed === null
      ? []
      : [`Role ${renamed.from} is now ${renamed.to}; its sessions keep their names`]),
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

export function moveText(result: MoveOutput): string {
  const { config, copied, from, history, instructions, projects, sessions, to } = result;
  const { messages, next, questions, removedConfig, resumed, unavailable, work } = result;
  const names = projects.map(({ project }) => project).join(", ");
  return textOf([
    `${resumed ? "Finished moving" : "Moved"} ${names} from ${from} to ${to}`,
    ...(sessions.length === 0 ? [] : [`Sessions: ${sessions.join(", ")}`]),
    ...(messages.length === 0 ? [] : [`Unread messages: ${messages.join(", ")}`]),
    ...(questions.length === 0 ? [] : [`Pending questions: ${questions.join(", ")}`]),
    ...(work.length === 0 ? [] : [`Work in progress: ${work.join(", ")}`]),
    ...copied.map((path) => `Copied ${path}`),
    ...instructions
      .filter(({ action }) => action === "create" || action === "update")
      .map(({ path }) => `Updated ${path}`),
    ...unavailable.map((project) => `No instructions for ${project}: its checkout cannot be read`),
    `Older history stays in ${from}: ${history}`,
    ...next.map((command) => `Next: ${command}`),
    ...nextSteps([
      ...config,
      ...copied,
      ...(removedConfig === null ? [] : [`the removal of ${removedConfig}`]),
    ]),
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
  const { address, commit, files, instructions, open, renamed, resumed, workFiles } = result;
  return textOf([
    `${resumed ? "Finished removing" : "Removed"} role ${address}`,
    ...(renamed === null
      ? []
      : [`Role ${renamed.from} is now ${renamed.to}; its sessions keep their names`]),
    ...instructions.map((path) => `Kept ${path}, which no role reads now`),
    ...workFiles.map((path) => `Updated ${path}`),
    ...openLines(open),
    ...files.map(fileLine),
    ...nextSteps(commit),
  ]);
}

export function removeText({ config, open, project }: RemoveOutput): string {
  return textOf([`Removed project ${project}`, ...openLines(open), `Next: commit ${config}`]);
}
