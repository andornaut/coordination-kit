// Print a command's report: text for the person or agent that ran it, or with --format json the whole
// report for a tool.
import type { Problem } from "./problems.ts";
import type { Ports, Request } from "./types.ts";
import { isObject as isRow } from "./values.ts";

type Row = Record<string, unknown>;

const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const words = (...parts: unknown[]) => parts.filter((part) => part && part !== true).join(", ");

function sessionLine(session: Row, items: unknown): string {
  const { action, busy, crew, draftLost, endedBy, harness, instructions, interrupted, name } =
    session;
  const orientation = isRow(session.orientation) ? session.orientation.state : undefined;
  const held = Array.isArray(items) && items.length ? `items ${items.join(" ")}` : "";
  const facts = words(
    session.state,
    action,
    busy ? "busy" : "",
    endedBy ? `ended by ${String(endedBy)}` : "",
    interrupted ? "turn interrupted" : "",
    draftLost ? "draft lost" : "",
    held,
    orientation ? `instructions ${String(orientation)}` : "",
    isRow(instructions) ? instructions.path : "",
  );
  const place = words(
    harness,
    session.lead === true ? "lead" : "",
    crew === name ? "" : crew,
    typeof session.pane === "string" ? `pane ${session.pane}` : "",
  );
  return `  ${String(name)} (${place}): ${facts}`;
}

function crewLines(crews: unknown): string[] {
  return Object.entries(isRow(crews) ? crews : {}).flatMap(([crew, counts]) => {
    const { pendingQuestions, unread } = counts as Record<string, number>;
    const open = words(
      pendingQuestions && `pending questions ${pendingQuestions}`,
      unread && `unread messages ${unread}`,
    );
    return open ? [`  ${crew}: ${open}`] : [];
  });
}

const section = (title: string, lines: string[]) => (lines.length ? [title, ...lines] : []);

/** The text of REPORT. Its sections depend on which fields the command reports. */
function reportText(report: Row): string {
  const { coordination, crewCheck, kits, wakes } = report;
  const delivery = isRow(report.delivery) ? report.delivery : {};
  const runner = isRow(report.runner) ? report.runner : delivery.managed ? delivery.runner : null;
  const checked = rows(isRow(crewCheck) ? crewCheck.sessions : []);
  const itemsOf = (name: unknown) => checked.find((session) => session.name === name)?.items;
  const installed = isRow(kits) && isRow(kits.installed) ? kits.installed : {};
  const unreadable = isRow(kits) && isRow(kits.unreadable) ? kits.unreadable : {};
  const found = (title: string, list: unknown) =>
    section(
      title,
      (rows(list) as unknown as Problem[]).map(({ code, line, message, path, subject }) => {
        // The other kits leave the subject and the file out of their messages.
        const about = subject && !message.includes(subject) ? `${subject}: ` : "";
        const named = path && (message.includes(path) || subject?.includes(path));
        const file = path && path !== "." && !named ? `${path}${line ? `:${line}` : ""}: ` : "";
        return `  ${about}${file}${message} [${code}]`;
      }),
    );
  const problems = found("Problems:", report.problems);
  return [
    ...section(
      "Kits:",
      Object.entries(installed).map(
        ([kit, version]) =>
          `  ${kit} ${String(version ?? (kit in unreadable ? "unreadable" : "missing"))}`,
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
      rows(report.sessions).map((session) => sessionLine(session, itemsOf(session.name))),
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
    ...found("Warnings:", report.warnings),
    ...(problems.length ? problems : report.complete === false ? [] : ["No problems."]),
    ...section(
      "Next:",
      ((report.next ?? []) as string[]).map((command) => `  ${command}`),
    ),
  ].join("\n");
}

export function printReport(
  { output = console.log }: Pick<Ports, "output">,
  { format }: Pick<Request, "format">,
  report: object,
): void {
  output(format === "json" ? JSON.stringify(report, null, 2) : reportText(report as Row));
}
