// The reports of the commands: what --format json prints, and their text.
import { isAbsolute } from "node:path";

import { itemOf } from "../core/address.ts";
import type { Rendered } from "../core/cli/io.ts";
import { titled } from "../core/cli/text.ts";
import { isRecord as isRow } from "../core/validate.ts";
import type { Problem } from "./problems.ts";

type Row = Record<string, unknown>;

/** What a command did or found. A command whose report has problems exits 1. */
export type Report = Readonly<
  Row & { schema: number; ok: boolean; problems: Problem[]; warnings: Problem[] }
>;

/** The report of SCHEMA with FIELDS. */
export const reported = <F extends Pick<Report, "problems" | "warnings">>(
  schema: number,
  fields: F,
) => ({ schema, ok: !fields.problems.length, ...fields });

const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);

const words = (...parts: unknown[]) => parts.filter((part) => part && part !== true).join(", ");

/** Why an ACTION of a regroup left nothing to do. The reason of any other one is a problem. */
const outcomeReason = (action: unknown, reason: unknown): string =>
  typeof reason === "string" && ["regrouped", "scheduled", "unchanged"].includes(String(action))
    ? reason.replace(/^Th(?=e |is )/, "th")
    : "";

/** What became of the startup instructions, by the state of the message that carries them. */
function instructionsWords(state: unknown): string {
  // A start sends the same text once, so the session handled it before.
  return state === "taken" || state === "closed"
    ? "already has its instructions"
    : state
      ? `instructions ${String(state)}`
      : "";
}

/** SESSION as one line. */
function sessionLine(session: Row): string {
  const { action, address, busy, draftLost, endedBy, harness, instructions, interrupted } = session;

  const startupMessage = isRow(session.startupMessage) ? session.startupMessage : {};
  const facts = words(
    session.state,
    action,
    outcomeReason(action, session.reason),
    session.waitsForAnswer ? "waits for the user's answer" : "",
    busy ? "busy" : "",
    endedBy ? `ended by ${String(endedBy)}` : "",
    interrupted ? "turn interrupted" : "",
    draftLost ? "draft lost" : "",
    session.paneClosed ? "tmux pane closed" : "",
    session.removed
      ? itemOf(String(address)) === undefined
        ? "removed, because its task is closed"
        : "removed, because its work item is no longer its own"
      : "",
    session.item ? `has ${String(session.item)}` : session.task ? "task sent" : "",
    instructionsWords(startupMessage.state),
    startupMessage.nextAction,
    isRow(instructions) ? instructions.path : "",
  );
  const place = words(
    harness,
    session.lead === true ? "lead" : "",
    typeof session.pane === "string" ? `pane ${session.pane}` : "",
  );
  return `  ${String(address)} (${place}): ${facts}`;
}

/** How to open the tmux session NAME, from a plain terminal and from inside tmux. */
export const attachLine = (name: string): string =>
  `tmux attach -t ${name} (inside tmux: tmux switch-client -t ${name})`;

/**
 * How to open the live SESSIONS of a start or restart. No other report has live entries with an
 * action.
 */
function openLines(sessions: Row[]): string[] {
  const live = sessions.filter(({ action, state }) => action && state === "live");
  const tmuxSessions = new Set(live.flatMap(({ tmuxSession }) => tmuxSession ?? []));
  const servers = new Set(live.flatMap(({ server }) => server ?? []));
  return [
    ...[...tmuxSessions].map((name) => attachLine(String(name))),
    ...[...servers].map(
      (name) => `The Pi Roam sessions are on the page of the server ${String(name)}`,
    ),
  ];
}

const section = (title: string, lines: string[]) => (lines.length ? [title, ...lines] : []);

const problems = (value: unknown) => rows(value) as unknown as Problem[];

/**
 * A problem as one line, `error: SUBJECT: MESSAGE (CODE)`, as the kit's `check` prints it. The
 * subject is the most specific thing to fix: the file, as PROJECT:PATH when it is relative to a
 * project, with the JSON pointer that leads the message of a `config-invalid` problem.
 */
function problemLine(
  kind: "error" | "warning",
  { code, line, message, path, subject }: Problem,
): string {
  const file = path && path !== "." ? `${path}${line ? `:${line}` : ""}` : "";
  const about =
    file && (isAbsolute(file) || !subject) ? file : [subject, file].filter(Boolean).join(":");
  // The message of another check can start with the file or the subject itself.
  const start = [path, subject].find((part) => part && message.startsWith(`${part}: `));
  const rest = start ? message.slice(start.length + 2) : message;
  const pointer = (file && code === "config-invalid" && /^\/\S*(?=: )/.exec(rest)?.[0]) || "";
  const text = (pointer ? rest.slice(pointer.length + 2) : rest).replaceAll(/\s+/g, " ");
  return `${kind}: ${about ? `${about}${pointer}: ` : ""}${text} (${code})`;
}

const problemLines = (report: Row): string[] => [
  ...problems(report.warnings).map((found) => problemLine("warning", found)),
  ...problems(report.problems).map((found) => problemLine("error", found)),
];

/**
 * The text of REPORT on the sessions of ABOUT, without its problems.
 * Its sections depend on which fields the command reports.
 */
function reportText(report: Row, about: string): string {
  const { runner, wakes } = report;
  const sessions = rows(report.sessions);
  return [
    ...(Array.isArray(report.sessions) && !report.sessions.length
      ? [titled("No sessions", about)]
      : []),
    ...section(
      `${titled("Sessions", about)}:`,
      sessions.map((session) => sessionLine(session)),
    ),
    ...(typeof report.detachedOutput === "string"
      ? [`Output of the detached command: ${report.detachedOutput}`]
      : []),
    ...(isRow(wakes) ? [`Wakes: ${wakes.paused ? "paused" : "running"}`] : []),
    ...(isRow(runner) ? [`Delivery runner: ${words(runner.action, runner.reason)}`] : []),
    ...section(
      "Next:",
      openLines(sessions).map((command) => `  ${command}`),
    ),
  ].join("\n");
}

const lines = (...parts: string[]): string => {
  const text = parts.filter(Boolean).join("\n");
  return text && `${text}\n`;
};

/**
 * The text of a command that did something: its problems, why it did not do all of it, go to
 * stderr.
 */
export const causeText = (report: Report, about: string): Rendered => ({
  err: lines(...problemLines(report)),
  out: lines(reportText(report, about)),
});
