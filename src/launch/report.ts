// The reports of the commands: what --format json prints, and their text.
import { isAbsolute } from "node:path";

import type { Rendered } from "../core/cli/io.ts";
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

const count = (number: number, word: string): string =>
  number ? `${number} ${word}${number === 1 ? "" : "s"}` : "";

/** Why an ACTION of a regroup left nothing to do. The reason of any other one is a problem. */
const outcomeReason = (action: unknown, reason: unknown): string =>
  typeof reason === "string" && ["regrouped", "scheduled", "unchanged"].includes(String(action))
    ? reason.replace(/^Th(?=e |is )/, "th")
    : "";

/** SESSION as one line. CROWDED, when the report has others of its crew, makes it name the crew. */
function sessionLine(session: Row, items: unknown, crowded: boolean): string {
  const { action, busy, crew, draftLost, endedBy, harness, instructions, interrupted, name } =
    session;

  const startupMessage = isRow(session.startupMessage) ? session.startupMessage : {};
  const held = Array.isArray(items) && items.length ? `items ${items.join(" ")}` : "";
  const facts = words(
    session.state,
    action,
    outcomeReason(action, session.reason),
    session.waitsForAnswer ? "waits for the user's answer" : "",
    busy ? "busy" : "",
    endedBy ? `ended by ${String(endedBy)}` : "",
    interrupted ? "turn interrupted" : "",
    draftLost ? "draft lost" : "",
    held,
    startupMessage.state ? `instructions ${String(startupMessage.state)}` : "",
    startupMessage.nextAction,
    isRow(instructions) ? instructions.path : "",
  );
  const place = words(
    harness,
    session.lead === true ? "lead" : "",
    crew === name && !crowded ? "" : crew,
    typeof session.pane === "string" ? `pane ${session.pane}` : "",
  );
  return `  ${String(name)} (${place}): ${facts}`;
}

function crewLines(crews: unknown): string[] {
  return Object.entries(isRow(crews) ? crews : {}).flatMap(([crew, counts]) => {
    const { pendingQuestions = 0, unread = 0 } = counts as Record<string, number>;
    const open = words(
      count(pendingQuestions, "pending question"),
      count(unread, "unread message"),
    );
    return open ? [`  ${crew}: ${open}`] : [];
  });
}

/** The most commits or branches of an app that the text shows. */
const SHOWN = 10;

/** The first LINES, and how many more there are. */
const shown = (lines: string[]): string[] =>
  lines.length > SHOWN
    ? [...lines.slice(0, SHOWN), `      and ${lines.length - SHOWN} more`]
    : lines;

/** The work of an app, which says so when there is nothing. */
function workLines(work: Row): string[] {
  const { app, branches, items, live, nextDelivery, shipsNext } = work;
  const released = isRow(live) ? live : null;
  const commits = Array.isArray(shipsNext) ? (shipsNext as string[]) : [];
  return [
    `  ${String(app)}: ${
      released
        ? `live ${words(released.tag ?? String(released.commit).slice(0, 12), released.at)}`
        : live === null
          ? "nothing deployed or tagged"
          : "what is live is unknown"
    }`,
    ...(released ? [`    Ships next: ${count(commits.length, "commit") || "nothing"}`] : []),
    ...shown(commits.map((subject) => `      ${subject}`)),
    ...(nextDelivery ? [`    Next delivery: ${String(nextDelivery)}`] : []),
    ...shown(
      rows(branches).map(
        ({ ahead, at, branch, subject }) =>
          `    Branch ${String(branch)}: ${ahead ? `${words(at)}, ${String(subject)}` : "no commit yet"}`,
      ),
    ),
    ...rows(items).map(
      ({ blocked, id, milestone, session, title }) =>
        `    Item ${String(id)} (${words(milestone, blocked ? "blocked" : "", session)}): ${String(title)}`,
    ),
  ];
}

/** How to open the tmux session NAME, from a plain terminal and from inside tmux. */
export const attachLine = (name: string): string =>
  `tmux attach -t ${name} (inside tmux: tmux switch-client -t ${name})`;

/** How to open the live SESSIONS of a start or restart. No other report has live entries with an action. */
function openLines(sessions: Row[]): string[] {
  const live = sessions.filter(({ action, state }) => action && state === "live");
  const tmuxSessions = [...new Set(live.flatMap(({ tmuxSession }) => tmuxSession ?? []))];
  return [
    ...tmuxSessions.map((name) => attachLine(String(name))),
    ...(live.some(({ harness }) => harness === "pi-roam")
      ? ["The Pi Roam sessions are on the page of their server"]
      : []),
  ];
}

const section = (title: string, lines: string[]) => (lines.length ? [title, ...lines] : []);

const problems = (value: unknown) => rows(value) as unknown as Problem[];

/**
 * A problem as one line, `error: SUBJECT: MESSAGE (CODE)`, as the kit's `check` prints it. The subject is
 * the most specific thing to fix: the file, as APP:PATH when it is relative to an app, with the JSON
 * pointer that leads the message of a `config-invalid` problem.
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

/** `2 problems, 1 warning`, or `No problems`. */
function countLine(report: Row): string {
  const found = count(problems(report.problems).length, "problem") || "No problems";
  return words(found, count(problems(report.warnings).length, "warning"));
}

/** The text of REPORT without its problems. Its sections depend on which fields the command reports. */
function reportText(report: Row): string {
  const { coordination, crewCheck, wakes } = report;
  const delivery = isRow(report.delivery) ? report.delivery : {};
  const runner = isRow(report.runner) ? report.runner : delivery.managed ? delivery.runner : null;
  const checked = rows(isRow(crewCheck) ? crewCheck.sessions : []);
  const itemsOf = (name: unknown) => checked.find((session) => session.name === name)?.items;
  const sessions = rows(report.sessions);
  return [
    ...(Array.isArray(report.sessions) && !report.sessions.length ? ["Sessions: none"] : []),
    ...section(
      "Sessions:",
      sessions.map((session) =>
        sessionLine(
          session,
          itemsOf(session.name),
          sessions.filter(({ crew }) => crew === session.crew).length > 1,
        ),
      ),
    ),
    ...(typeof report.detachedOutput === "string"
      ? [`Output of the detached command: ${report.detachedOutput}`]
      : []),
    ...section("Open in the crews:", crewLines(isRow(coordination) ? coordination.crews : null)),
    ...(isRow(wakes) ? [`Wakes: ${wakes.paused ? "paused" : "running"}`] : []),
    ...(isRow(runner)
      ? [`Delivery runner: ${words(runner.status, runner.action, runner.reason)}`]
      : []),
    ...section("Work:", rows(report.work).flatMap(workLines)),
    ...section(
      "Next:",
      [...((report.next ?? []) as string[]), ...openLines(sessions)].map(
        (command) => `  ${command}`,
      ),
    ),
  ].join("\n");
}

const lines = (...parts: string[]): string => {
  const text = parts.filter(Boolean).join("\n");
  return text && `${text}\n`;
};

/** The text of a command that did something: its problems, why it did not do all of it, go to stderr. */
export const causeText = (report: Report): Rendered => ({
  err: lines(...problemLines(report)),
  out: lines(reportText(report)),
});

/** The text of a command that was asked for the problems. */
export const answerText = (report: Report): string =>
  lines(reportText(report), ...problemLines(report), countLine(report));
