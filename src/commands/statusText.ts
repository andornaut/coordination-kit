// The text form of `status`: what waits, the sessions, the runner, the work of each project, the
// next commands and the problems.
import { itemName, senderName } from "../core/address.ts";
import { counted, oneLine, problemCount, problemLine, textOf, titled } from "../core/cli/text.ts";
import type { StatusReport } from "../status/collect.ts";
import type { ProjectWork } from "../status/projectWork.ts";
import type { StatusSession } from "../status/sessions.ts";
import type { UnreadMessage } from "../store/types.ts";
import type { Asked } from "./args.ts";
import { type SessionLookup, shownSession } from "./sessionLookup.ts";
import type { Status } from "./status.ts";
import { questionLines } from "./store/questionText.ts";
import { planFact, reviewFact } from "./workText.ts";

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

function storeLines({ pendingQuestions, unread }: StatusReport, find: SessionLookup): string[] {
  if (pendingQuestions === null || unread === null) {
    return ["Pending questions and unread messages: unknown"];
  }
  return [
    counted(pendingQuestions.length, "pending question"),
    ...pendingQuestions.flatMap(questionLines),
    counted(unread.length, "unread message"),
    ...unread.map((message) => {
      const { id, session, to, wake } = message;
      const recipient = session === null ? to : shownSession(find, session);
      return `- ${id} from ${senderName(message)} to ${recipient}${wakeText(wake)}`;
    }),
  ];
}

function sessionLine(session: StatusSession, { problems }: StatusReport): string {
  const { address, archived, harness, lead, pane, reason, state, waitsForAnswer } = session;
  const place = words(harness, lead && "lead", pane !== undefined && `pane ${pane}`);
  // A problem says the reason of a blocked session, and can say that of another one.
  const isProblem = state === "blocked" || problems.some(({ message }) => message === reason);
  const why = !isProblem && reason !== undefined && ` (${oneLine(reason)})`;
  const waits = waitsForAnswer === true ? ", waits for the user's answer" : "";
  const app = { codex: "Codex", "pi-roam": "Pi Roam" }[harness as string] ?? "the Claude app";
  const inApp = archived === true ? `, archived in ${app}` : "";
  return `- ${address} (${place}): ${state}${inApp}${why || ""}${waits}`;
}

function liveText({ live }: ProjectWork): string {
  if (live === null) {
    return "what is live is unknown";
  }
  return live.commit === null
    ? "nothing deployed or tagged"
    : `live ${words(live.tag ?? live.commit.slice(0, 12), live.at)}`;
}

/** What failed after the last push, which Delivery Kit's own `status` describes. */
function failedPush({ delivery }: ProjectWork): string[] {
  const { ci, deployment, pushed } = delivery ?? {};
  const failed = words(
    (ci === "failure" || ci === "timeout" || ci === "unauthenticated") && `CI ${ci}`,
    deployment === "failure" && "deployment failure",
  );
  return failed === "" ? [] : [`    Last push ${pushed?.slice(0, 12)}: ${failed}`];
}

/** What the pull request that an item needs waits for, or null for an item that needs none. */
function pullRequestFact(pr: NonNullable<ProjectWork["items"]>[number]["pr"]): string | null {
  if (pr === null) {
    return null;
  }
  const facts = {
    approved: "approved",
    "changes-requested": "has changes requested",
    closed: "closed",
    draft: "is a draft",
    merged: "merged",
    none: "needs a PR",
    unknown: "PR unknown",
    "waits-for-review": "waits for review",
  };
  return `${pr.number === null ? "" : `PR #${pr.number} `}${facts[pr.state]}`;
}

/** The work of a project, which says so when there is nothing or when it is unknown. */
function workLines(work: ProjectWork, find: SessionLookup): string[] {
  const { branches, delivery, items, notLive, project, shipsNext } = work;
  const skipped = delivery?.deployment === "skipped" && "deployment skipped";
  return [
    `- ${project}: ${liveText(work)}`,
    ...failedPush(work),
    ...(notLive === null || notLive.length === 0
      ? []
      : [`    Pushed, not live: ${words(counted(notLive.length, "commit"), skipped)}`]),
    ...shown((notLive ?? []).map((subject) => `      ${oneLine(subject)}`)),
    ...(shipsNext === null
      ? []
      : [
          `    Ships next: ${shipsNext.length === 0 ? "nothing" : counted(shipsNext.length, "commit")}`,
        ]),
    ...shown((shipsNext ?? []).map((subject) => `      ${oneLine(subject)}`)),
    ...(delivery?.next == null ? [] : [`    Next delivery: ${delivery.next}`]),
    ...(delivery?.gateFailed === true
      ? [
          "    The gate failed for the local HEAD: merge a fix, or gate it again with delivery-kit delivery ship",
        ]
      : []),
    ...(delivery?.state === "paused" ? ["    Delivery is paused"] : []),
    ...(branches === null ? ["    Branches: unknown"] : []),
    ...shown(
      (branches ?? []).map(
        ({ ahead, at, branch, subject }) =>
          `    Branch ${branch}: ${ahead ? `${at}, ${oneLine(subject)}` : "no commit yet"}`,
      ),
    ),
    ...(items === null ? ["    Items: unknown"] : []),
    ...(items ?? []).map(({ blocked, id, milestone, plan, pr, review, session, title }) => {
      const facts = words(
        milestone ?? "progress unknown",
        blocked === true && "blocked",
        planFact(plan),
        reviewFact(review),
        pullRequestFact(pr),
        session !== null && shownSession(find, session),
      );
      return `    Item ${itemName(project, id)} (${facts})${title === null ? "" : `: ${oneLine(title)}`}`;
    }),
  ];
}

export function statusText(report: Status, find: SessionLookup, { about }: Asked): string {
  const { changing, instructions, next, problems, rolesWithoutSession, runner } = report;
  const { sessions, wakes, warnings, work } = report;
  return textOf([
    titled("Status", about, "of"),
    ...(changing
      ? [
          "A command that changes sessions, such as a restart, is at work. Run status again when it ends",
        ]
      : []),
    ...(wakes.paused ? ["Wakes are paused"] : []),
    ...storeLines(report, find),
    ...section("Sessions:", [
      ...sessions.map((session) => sessionLine(session, report)),
      ...rolesWithoutSession.map((address) => `- ${address}: no session`),
    ]),
    ...(runner === null
      ? []
      : [
          `Delivery runner: ${runner.running === null ? "unknown" : runner.running ? "running" : "not running"}`,
        ]),
    ...section(
      "Work:",
      work.flatMap((project) => workLines(project, find)),
    ),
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
