// The text form of `status`: what waits, the sessions, the runner, the work of each project, the
// next commands and the problems.
import { senderName } from "../core/address.ts";
import { counted, oneLine, problemCount, problemLine, textOf } from "../core/cli/text.ts";
import type { StatusReport } from "../status/collect.ts";
import type { ProjectWork } from "../status/projectWork.ts";
import type { StatusSession } from "../status/sessions.ts";
import type { UnreadMessage } from "../store/types.ts";
import type { Status } from "./status.ts";
import { questionLines } from "./store/questionText.ts";

/** The most commits or branches of a project that the text shows. */
const SHOWN = 10;

const words = (...parts: (string | false | null | undefined)[]) =>
  parts.filter((part) => typeof part === "string" && part !== "").join(", ");

/** `title` and its lines; nothing without a line. */
const section = (title: string, lines: readonly string[]) =>
  lines.length === 0 ? [] : [title, ...lines];

/** The first `lines`, and how many more there are. */
const shown = (lines: readonly string[]): readonly string[] =>
  lines.length > SHOWN
    ? [...lines.slice(0, SHOWN), `      and ${lines.length - SHOWN} more`]
    : lines;

/** The wake of an unread message; nothing when none is recorded, as after a send for later. */
function wakeText({ outcome, reason }: UnreadMessage["wake"]): string {
  if (outcome === "accepted") {
    return ", woken";
  }
  return outcome === "unknown"
    ? ""
    : `, wake ${outcome}${reason === null ? "" : ` (${oneLine(reason)})`}`;
}

function storeLines({ pendingQuestions, unread }: StatusReport): string[] {
  if (pendingQuestions === null || unread === null) {
    return ["Pending questions and unread messages: unknown"];
  }
  return [
    counted(pendingQuestions.length, "pending question"),
    ...pendingQuestions.flatMap(questionLines),
    counted(unread.length, "unread message"),
    ...unread.map(
      (message) =>
        `- ${message.id} from ${senderName(message)} to ${message.session ?? message.to}${wakeText(message.wake)}`,
    ),
  ];
}

function sessionLine(session: StatusSession): string {
  const { address, harness, lead, name, pane, reason, state, waitsForAnswer } = session;
  const place = words(
    harness,
    address !== name && address,
    lead && "lead",
    pane !== undefined && `pane ${pane}`,
  );
  // The reason of a blocked session is its problem.
  const why = state !== "blocked" && reason !== undefined && ` (${oneLine(reason)})`;
  return `- ${name} (${place}): ${state}${why || ""}${waitsForAnswer === true ? ", waits for the user's answer" : ""}`;
}

function liveText({ live }: ProjectWork): string {
  if (live === null) {
    return "what is live is unknown";
  }
  return live.commit === null
    ? "nothing deployed or tagged"
    : `live ${words(live.tag ?? live.commit.slice(0, 12), live.at)}`;
}

/** The work of a project, which says so when there is nothing or when it is unknown. */
function workLines(work: ProjectWork): string[] {
  const { branches, delivery, items, project, shipsNext } = work;
  return [
    `- ${project}: ${liveText(work)}`,
    ...(shipsNext === null
      ? []
      : [
          `    Ships next: ${shipsNext.length === 0 ? "nothing" : counted(shipsNext.length, "commit")}`,
        ]),
    ...shown((shipsNext ?? []).map((subject) => `      ${oneLine(subject)}`)),
    ...(delivery?.next == null ? [] : [`    Next delivery: ${delivery.next}`]),
    ...(delivery?.state === "paused" ? ["    Delivery is paused"] : []),
    ...(branches === null ? ["    Branches: unknown"] : []),
    ...shown(
      (branches ?? []).map(
        ({ ahead, at, branch, subject }) =>
          `    Branch ${branch}: ${ahead ? `${at}, ${oneLine(subject)}` : "no commit yet"}`,
      ),
    ),
    ...(items === null ? ["    Items: unknown"] : []),
    ...(items ?? []).map(
      ({ blocked, id, milestone, session, title }) =>
        `    Item ${id} (${words(milestone ?? "progress unknown", blocked === true && "blocked", session)})${
          title === null ? "" : `: ${oneLine(title)}`
        }`,
    ),
  ];
}

export function statusText(report: Status): string {
  const { addresses, changing, instructions, next, problems, rolesWithoutSession, runner } = report;
  const { sessions, wakes, warnings, work } = report;
  return textOf([
    `Status of ${addresses.join(", ") || "every project"}`,
    ...(changing
      ? [
          "A command that changes sessions, such as a restart, is at work. Run status again when it ends",
        ]
      : []),
    ...(wakes.paused ? ["Wakes are paused"] : []),
    ...storeLines(report),
    ...section("Sessions:", [
      ...sessions.map(sessionLine),
      ...rolesWithoutSession.map((address) => `- ${address}: no session`),
    ]),
    ...(runner.status === "not configured"
      ? []
      : [`Delivery runner: ${runner.status === "unavailable" ? "unknown" : runner.status}`]),
    ...section("Work:", work.flatMap(workLines)),
    ...section(
      "Next:",
      next.map((line) => `  ${line}`),
    ),
    ...warnings.map(({ code, message, subject }) =>
      problemLine("warning", subject ?? "", message, code),
    ),
    ...problems.map(({ code, message, subject }) =>
      problemLine("error", subject ?? "", message, code),
    ),
    problemCount(problems.length, warnings.length),
    "",
    "For agents:",
    instructions,
  ]);
}
