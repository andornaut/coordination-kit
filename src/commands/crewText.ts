// The text forms of the crew, session and app commands.
import { counted, nextLine, problemCount, problemLine, textOf } from "../core/cli/text.ts";
import type { storeSessionRebind } from "../store/sessions/rebind.ts";
import type {
  JoinOutput,
  LeaveOutput,
  storeVibeEnd,
  TransferOutput,
} from "../store/sessions/service.ts";
import type { CrewAddOutput } from "./crewAdd.ts";
import type { CrewCheck } from "./crewCheck.ts";
import type { CrewList } from "./crewList.ts";
import type { MoveOutput } from "./move.ts";
import { fileLine } from "./project/initText.ts";
import type { RemoveOutput } from "./remove.ts";
import type { RenameOutput } from "./rename.ts";

export function joinText(result: JoinOutput & { readonly instructions?: string }): string {
  const { cleared, counts, crew, instructions, items, joined, lost, next, replaced, session } =
    result;
  const open = [
    ...(counts.inbox === 0 ? [] : [counted(counts.inbox, "message")]),
    ...(counts.questions === 0 ? [] : [counted(counts.questions, "pending question")]),
  ];
  return textOf([
    `${joined ? "Joined" : "Already a member of"} ${crew} as ${session.name}${session.lead ? ", its lead" : ""}`,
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

export function leaveText({ crew, lead, session }: LeaveOutput): string {
  return textOf([
    `${session} left ${crew}`,
    lead === null ? "The crew has no sessions now" : `The crew's lead is ${lead}`,
  ]);
}

export function transferText({ crews }: TransferOutput): string {
  return textOf(
    crews.map(({ crew, harness, lead, previous }) =>
      lead === previous
        ? `${lead} (${harness}) already leads ${crew}`
        : `${lead} (${harness}) now leads ${crew} instead of ${previous}`,
    ),
  );
}

export function rebindText({
  duplicate,
  session,
}: Awaited<ReturnType<typeof storeSessionRebind>>): string {
  return `${session} ${duplicate ? "already has" : "moved to"} the conversation of the reset\n`;
}

export function endText({ crew, retired }: ReturnType<typeof storeVibeEnd>): string {
  return retired
    ? `Ended the Vibe session of ${crew}\n`
    : `Nothing to end: the conversation is not the active Vibe session of ${crew}\n`;
}

export function crewListText({ crews }: CrewList): string {
  return textOf([
    counted(crews.length, "crew"),
    ...crews.map(({ address, default: isDefault, sessions }) => {
      const members = sessions.map(
        ({ harness, lead, name }) => `${name} (${harness}${lead ? ", lead" : ""})`,
      );
      return `- ${address}${isDefault ? ", default" : ""}: ${
        members.length === 0 ? "no sessions" : members.join(", ")
      }`;
    }),
  ]);
}

export function crewCheckText({ problems, sessions, warnings }: CrewCheck): string {
  return textOf([
    ...sessions.map(({ crew, harness, items, lost, name, running }) => {
      const state = running === null ? "may be running" : running ? "running" : "stopped";
      return [
        `- ${name} of ${crew}, ${harness}, ${state}`,
        ...(items.length === 0 ? [] : [`has ${items.join(", ")}`]),
        ...lost.map(({ item, session }) => `${session} took over ${item}`),
      ].join("; ");
    }),
    ...problems.map(({ code, message, subject }) => problemLine("error", subject, message, code)),
    ...warnings.map(({ code, message, subject }) => problemLine("warning", subject, message, code)),
    problemCount(
      problems.length,
      warnings.length,
      counted(sessions.length, "session").toLowerCase(),
    ),
  ]);
}

export function renameText(result: RenameOutput): string {
  const { config, from, kind, resumed, sessions, to, workFiles } = result;
  return textOf([
    `${resumed ? "Finished renaming" : "Renamed"} ${kind} ${from} to ${to}`,
    ...sessions.map((session) => `Session ${session.from} is now ${session.to}`),
    ...workFiles.map(({ path }) => `Updated ${path}`),
    `Next: commit ${config}${workFiles.length === 0 ? "" : " and the work files"}`,
  ]);
}

export function crewAddText(result: CrewAddOutput): string {
  const { config, crew, files, renamed, resumed, workFiles } = result;
  return textOf([
    `${resumed ? "Finished adding" : "Added"} crew ${crew}`,
    ...(renamed === null
      ? []
      : [`Crew ${renamed.from} is now ${renamed.to}; its sessions keep their names`]),
    ...workFiles.map(({ path }) => `Updated ${path}`),
    ...files.map(fileLine),
    "Next: init, for AGENTS.md",
    `Next: commit ${config}${workFiles.length === 0 ? "" : " and the work files"}`,
  ]);
}

export function moveText(result: MoveOutput): string {
  const { apps, config, copied, from, history, instructions, sessions, to } = result;
  const { messages, next, questions, removedConfig, resumed, unavailable, work } = result;
  const names = apps.map(({ app }) => app).join(", ");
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
    ...unavailable.map((app) => `No instructions for ${app}: its checkout cannot be read`),
    `Older history stays in ${from}: ${history}`,
    ...next.map((command) => `Next: ${command}`),
    removedConfig === null
      ? `Next: commit ${config.join(" and ")}`
      : `Next: commit ${config.join(" and ")}, and the removal of ${removedConfig}`,
  ]);
}

export function removeText({ app, config, open }: RemoveOutput): string {
  return textOf([
    `Removed app ${app}`,
    ...(open.length === 0 ? [] : ["Still open, with the command that settles each:"]),
    ...open.map(({ id, kind, settle }) => `- ${kind} ${id}: ${settle}`),
    `Next: commit ${config}`,
  ]);
}
