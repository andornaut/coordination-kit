// Print a command's report: text for the person or agent that ran it, or with --format json the whole
// report for a tool.
import { isAbsolute } from "node:path";

import type { Problem } from "./problems.ts";
import type { Ports, Request } from "./types.ts";
import { isObject as isRow } from "./values.ts";

type Row = Record<string, unknown>;

const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);

/** The names of the kits, by their keys in a report. */
const KITS: Record<string, string> = {
  coordinationKit: "coordination-kit",
  deliveryKit: "delivery-kit",
  workspaceKit: "workspace-kit",
};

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
 * A problem as one line, `error: SUBJECT: MESSAGE (CODE)`, the form that the kits share. The subject is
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
  // Another kit's message can start with the file or the subject itself.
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
  const { coordination, crewCheck, kits, wakes } = report;
  const delivery = isRow(report.delivery) ? report.delivery : {};
  const runner = isRow(report.runner) ? report.runner : delivery.managed ? delivery.runner : null;
  const checked = rows(isRow(crewCheck) ? crewCheck.sessions : []);
  const itemsOf = (name: unknown) => checked.find((session) => session.name === name)?.items;
  const sessions = rows(report.sessions);
  const installed = isRow(kits) && isRow(kits.installed) ? kits.installed : {};
  const unreadable = isRow(kits) && isRow(kits.unreadable) ? kits.unreadable : {};
  return [
    ...section(
      "Kits:",
      Object.entries(installed)
        // Delivery Kit is optional, and a missing one that is needed is a problem of the report.
        .filter(([kit, version]) => kit !== "deliveryKit" || version !== null || kit in unreadable)
        .map(
          ([kit, version]) =>
            `  ${KITS[kit]} ${String(version ?? (kit in unreadable ? "unreadable" : "missing"))}`,
        ),
    ),
    ...section(
      "Upgraded:",
      rows(report.upgraded).map(
        ({ from, kit, to }) => `  ${String(kit)}: ${String(from)} to ${String(to)}`,
      ),
    ),
    ...section(
      "Apps:",
      rows(report.apps).map(({ action, id, path }) => `  ${String(id)}: ${words(action, path)}`),
    ),
    ...section(
      "Changed files:",
      ((report.changed ?? []) as string[]).map((path) => `  ${path}`),
    ),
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
    ...section(
      "Leads:",
      rows(report.leads).map(
        ({ crew, lead, previous }) =>
          `  ${String(crew)}: ${words(lead, previous === lead ? "" : `before ${String(previous)}`)}`,
      ),
    ),
    ...(typeof report.detachedOutput === "string"
      ? [`Output of the detached command: ${report.detachedOutput}`]
      : []),
    ...section("Open in the crews:", crewLines(isRow(coordination) ? coordination.crews : null)),
    ...(isRow(wakes)
      ? [`Wakes: ${wakes.paused === null ? "unknown" : wakes.paused ? "paused" : "running"}`]
      : []),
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

/**
 * Print REPORT. Its problems are the "answer" of a command that was asked for them, which goes to stdout,
 * or the "cause" why an action was not done, which goes to stderr. JSON always holds them.
 */
export function printReport(
  { errorOutput = console.error, output = console.log }: Pick<Ports, "errorOutput" | "output">,
  { format }: Pick<Request, "format">,
  problemsAre: "answer" | "cause",
  report: { schema: number; problems: Problem[]; warnings: Problem[] } & Record<string, unknown>,
): void {
  const { schema, ...rest } = report;
  if (format === "json") {
    output(JSON.stringify({ schema, ok: !report.problems.length, ...rest }));
    return;
  }
  const text = reportText(rest);
  const lines = problemLines(rest);
  if (problemsAre === "answer") {
    output([text, ...lines, countLine(rest)].filter(Boolean).join("\n"));
    return;
  }
  if (text) {
    output(text);
  }
  if (lines.length) {
    errorOutput(lines.join("\n"));
  }
}
