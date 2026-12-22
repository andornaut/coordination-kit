// The text forms of the crew, session, app and wake commands.
import { counted, nextLine, oneLine, textOf } from "../core/cli/text.ts";
import type {
  JoinOutput,
  LeaveOutput,
  storeMistralEnd,
  storeSessionRebind,
} from "../store/sessions/service.ts";
import type { CrewCheck } from "./crewCheck.ts";
import type { CrewList } from "./crewList.ts";
import type { InstructionsRefresh } from "./project/instructions.ts";
import type { RenameOutput } from "./rename.ts";
import type { RetireOutput } from "./retire.ts";

/** What the join did to the managed AGENTS.md sections. */
function instructionsLines(files: readonly InstructionsRefresh[]): string[] {
  const lines = files.flatMap(({ action, path }) =>
    action === "update"
      ? [`Updated the managed section of ${path}`]
      : action === "markers-invalid"
        ? [`Left ${path} as it is: its managed section needs one valid pair of markers`]
        : action === "skipped"
          ? [`No managed section to update in ${path}`]
          : [],
  );
  return lines.length > 0 ? lines : ["AGENTS.md needed no update"];
}

export function joinText(
  result: JoinOutput & { readonly instructions?: readonly InstructionsRefresh[] },
): string {
  const { cleared, counts, crew, instructions, items, joined, lost, next, session } = result;
  const open = [
    ...(counts.inbox === 0 ? [] : [counted(counts.inbox, "message")]),
    ...(counts.questions === 0 ? [] : [counted(counts.questions, "pending question")]),
  ];
  return textOf([
    `${joined ? "Joined" : "Already a member of"} ${crew} as ${session.name}${session.lead ? ", its lead" : ""}`,
    ...(cleared === undefined ? [] : ["The session continues after /clear"]),
    ...(instructions === undefined ? [] : instructionsLines(instructions)),
    ...(open.length === 0 ? [] : [`Waiting: ${open.join(", ")}`]),
    ...(items.length === 0 ? [] : [`Your work items: ${items.join(", ")}`]),
    ...lost.map((entry) => `${entry.session} took over ${entry.item}`),
    ...nextLine(next),
  ]);
}

export function leaveText({ crew, lead, session }: LeaveOutput): string {
  return textOf([
    `${session} left ${crew}`,
    lead === null ? "The crew has no sessions now" : `The crew's lead is ${lead}`,
  ]);
}

export function rebindText({
  duplicate,
  session,
}: Awaited<ReturnType<typeof storeSessionRebind>>): string {
  return `${session} ${duplicate ? "already has" : "moved to"} the conversation of the reset\n`;
}

export function endText({ crew, retired }: ReturnType<typeof storeMistralEnd>): string {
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
    `Checked ${sessions.length === 0 ? "no" : sessions.length} session${sessions.length === 1 ? "" : "s"}: ${
      problems.length === 0 ? "no problems" : counted(problems.length, "problem")
    }`,
    ...problems.map(({ message }) => `Problem: ${oneLine(message)}`),
    ...warnings.map(({ message }) => `Warning: ${oneLine(message)}`),
    ...sessions.map(({ crew, harness, items, lost, name, running }) => {
      const state = running === null ? "may be running" : running ? "running" : "stopped";
      return [
        `- ${name} of ${crew}, ${harness}, ${state}`,
        ...(items.length === 0 ? [] : [`has ${items.join(", ")}`]),
        ...lost.map(({ item, session }) => `${session} took over ${item}`),
      ].join("; ");
    }),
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

export function retireText({ app, config, open }: RetireOutput): string {
  return textOf([
    `Retired app ${app}`,
    ...(open.length === 0 ? [] : ["Still open, with the command that settles each:"]),
    ...open.map(({ id, kind, settle }) => `- ${kind} ${id}: ${settle}`),
    `Next: commit ${config}`,
  ]);
}

export function pauseText({ paused }: { readonly paused: boolean }): string {
  return paused
    ? "Wakes are paused; messages are still stored\nNext: wake resume\n"
    : "Wakes are not paused\n";
}

export function resumeText({
  paused,
  wakes,
}: {
  readonly paused: boolean;
  readonly wakes: readonly { readonly crew: string; readonly status: string }[];
}): string {
  return textOf([
    paused ? "Wakes are still paused" : "Wakes are on",
    ...wakes.map(({ crew, status }) =>
      status === "accepted" ? `Woke ${crew}` : `${crew} sees its messages at its next inbox check`,
    ),
  ]);
}
