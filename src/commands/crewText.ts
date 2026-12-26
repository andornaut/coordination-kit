// The text forms of the crew, session and app commands.
import type { Rendered } from "../core/cli/io.ts";
import {
  counted,
  nextLine,
  problemCount,
  problemLine,
  textOf,
  withCauses,
} from "../core/cli/text.ts";
import type { storeSessionRebind } from "../store/sessions/rebind.ts";
import type {
  JoinOutput,
  LeaveOutput,
  PromoteOutput,
  storeVibeEnd,
} from "../store/sessions/service.ts";
import type { CrewAddOutput } from "./crewAdd.ts";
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
      : action === "skipped"
        ? [`No managed section to update in ${path}`]
        : [],
  );
  return lines.length > 0 || files.some(({ action }) => action === "markers-invalid")
    ? lines
    : ["AGENTS.md needed no update"];
}

export function joinText(
  result: JoinOutput & { readonly instructions?: readonly InstructionsRefresh[] },
): Rendered {
  const { cleared, counts, crew, instructions, items, joined, lost, next, session } = result;
  const open = [
    ...(counts.inbox === 0 ? [] : [counted(counts.inbox, "message")]),
    ...(counts.questions === 0 ? [] : [counted(counts.questions, "pending question")]),
  ];
  return withCauses(
    [
      `${joined ? "Joined" : "Already a member of"} ${crew} as ${session.name}${session.lead ? ", its lead" : ""}`,
      ...(cleared === undefined ? [] : ["The session continues after /clear"]),
      ...(instructions === undefined ? [] : instructionsLines(instructions)),
      ...(open.length === 0 ? [] : [`Waiting: ${open.join(", ")}`]),
      ...(items.length === 0 ? [] : [`Your work items: ${items.join(", ")}`]),
      ...lost.map((entry) => `${entry.session} took over ${entry.item}`),
      ...nextLine(next),
    ],
    // The join succeeded; a section it could not refresh is a warning.
    (instructions ?? [])
      .filter(({ action }) => action === "markers-invalid")
      .map(({ path }) =>
        problemLine(
          "warning",
          path,
          "left as it is: its managed section needs one valid pair of markers",
          "instructions-markers-invalid",
        ),
      ),
  );
}

export function leaveText({ crew, lead, session }: LeaveOutput): string {
  return textOf([
    `${session} left ${crew}`,
    lead === null ? "The crew has no sessions now" : `The crew's lead is ${lead}`,
  ]);
}

export function promoteText({ crews }: PromoteOutput): string {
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
  const { config, crew, renamed, resumed, workFiles } = result;
  return textOf([
    `${resumed ? "Finished adding" : "Added"} crew ${crew}`,
    ...(renamed === null
      ? []
      : [`Crew ${renamed.from} is now ${renamed.to}; its sessions keep their names`]),
    ...workFiles.map(({ path }) => `Updated ${path}`),
    "Next: init, for the instructions of the crews and AGENTS.md",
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
