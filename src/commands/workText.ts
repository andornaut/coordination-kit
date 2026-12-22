// The text forms of the `work` verbs: what happened to the named item, then the next command.
import { counted, indented, nextLine, oneLine, textOf } from "../core/cli/text.ts";
import type { runAiReview } from "../work/aiReview.ts";
import type { SyncNote, SyncResult } from "../work/journalSync.ts";
import type {
  workBlock,
  workClose,
  workDrop,
  workHistoryOf,
  workShow,
  workTake,
} from "../work/live.ts";
import type { workNew } from "../work/new.ts";

/** Whether `work list` left out items of other apps; kept out of the JSON report. */
export const otherApps = Symbol("otherApps");

/** The start of a commit ID, enough to name it to Git. */
const short = (commit: string) => commit.slice(0, 12);

/** What the store closed an item as, and the commit that released it. */
function finish(record: {
  readonly commit: string | null;
  readonly finishedStatus: string | null;
}) {
  return `${record.finishedStatus}${record.commit === null ? "" : `, released by commit ${short(record.commit)}`}`;
}

type Item = { readonly app: string; readonly id: string };
type Synced = { readonly sync: SyncNote | null };
type Written = ReturnType<typeof workDrop> & Synced;

const name = ({ app, id }: Item) => `${app}:${id}`;

/** The items a sync left out, each with what settles it. */
function unsyncedLines(
  app: string,
  { conflicts, invalid }: Pick<SyncResult, "conflicts" | "invalid">,
) {
  return [
    ...conflicts.map(
      (id) =>
        `Conflict in ${app}:${id}: work sync ${app} --resolve ${id}=local, or ${id}=published`,
    ),
    ...invalid.map(({ id, message }) => `Not synced ${app}:${id}: ${oneLine(message)}`),
  ];
}

/** What the sync after a change left to do; nothing when it synced or the app does not sync. */
function syncLines(app: string, sync: SyncNote | null): string[] {
  if (sync === null || sync.status === "synced") {
    return [];
  }
  if (!("code" in sync)) {
    return unsyncedLines(app, sync);
  }
  const cause = `${sync.code}${sync.reason === undefined ? "" : `: ${oneLine(sync.reason)}`}`;
  return [
    sync.status === "pending"
      ? `Recorded here; the next work command shares it (${cause})`
      : `Recorded here but not shared (${cause})`,
  ];
}

/** The text of a change: its line, then the notice, the sync and the next command. */
function changed(result: Written, line: string): string {
  const { app, next, notice, sync } = result;
  return textOf([
    line,
    ...(notice === undefined ? [] : [`Sent ${notice.recipient} a message about it`]),
    ...syncLines(app, sync),
    ...nextLine(next),
  ]);
}

export function newText(result: Awaited<ReturnType<typeof workNew>> & Synced): string {
  const { app, next, path, status, sync } = result;
  return textOf([
    `Wrote ${name(result)}, ${status}, to ${path}`,
    ...syncLines(app, sync),
    ...nextLine(`commit the file on the default branch, then ${next}`),
  ]);
}

type Placed = Pick<Awaited<ReturnType<typeof workTake>>, "assignee" | "branch" | "worktree">;

function worktreeLines({ branch, worktree }: Placed): string[] {
  return worktree !== null
    ? [`Worktree: ${worktree.path}${worktree.dirty ? ", with uncommitted changes" : ""}`]
    : branch !== null
      ? [`Branch: ${branch}, without a worktree`]
      : [];
}

export function takeText(result: Awaited<ReturnType<typeof workTake>> & Synced): string {
  const { app, assignee, duplicate, next, sync } = result;
  return textOf([
    `${assignee!.session} ${duplicate ? "already has" : "has"} ${name(result)}`,
    ...worktreeLines(result),
    ...syncLines(app, sync),
    ...nextLine(next),
  ]);
}

export function dropText(result: Written): string {
  const item = name(result);
  return changed(result, result.duplicate ? `No session has ${item}` : `Dropped ${item}`);
}

export function blockText(result: Awaited<ReturnType<typeof workBlock>> & Synced): string {
  const { duplicate, record } = result;
  return changed(
    result,
    `${name(result)} is ${duplicate ? "already " : ""}blocked: ${oneLine(record.block!.reason)}`,
  );
}

export function unblockText(result: Written): string {
  const item = name(result);
  return changed(result, result.duplicate ? `${item} is not blocked` : `Unblocked ${item}`);
}

export function readyText(result: Written): string {
  const item = name(result);
  return changed(
    result,
    result.duplicate
      ? `${item} is already ready, with the same summary and evidence`
      : `${item} is ready, with this summary and evidence`,
  );
}

export function closeText(result: Awaited<ReturnType<typeof workClose>> & Synced): string {
  const item = name(result);
  if (!("ci" in result)) {
    const { duplicate, record } = result;
    return changed(
      result,
      duplicate ? `${item} is already closed` : `Closed ${item} as ${finish(record)}`,
    );
  }
  const { app, ci, commit, next, sync } = result;
  const released = short(commit);
  const where =
    ci.sha === commit
      ? `its released commit ${released}`
      : `the later commit ${short(ci.sha)}, as its released commit ${released} has no runs,`;
  return textOf([
    `${item} stays open: CI on ${where} ${ci.state === "failed" ? "failed" : "has not finished"}`,
    ...ci.runs
      .filter(({ state }) => state !== "passed")
      .map((run) => `- ${oneLine(run.name)}: ${run.state}`),
    ...syncLines(app, sync),
    ...nextLine(`${next}, once CI passes`),
  ]);
}

type Review = ReturnType<typeof runAiReview>;
type Report = Extract<Review, { reports: unknown }>["reports"][number];

function reportLines(report: Report): string[] {
  if ("error" in report) {
    const { error, hint, name, reason } = report;
    const cause = [error, reason, hint].filter((part) => part !== undefined && part !== "");
    return [`- ${name} failed: ${oneLine(cause.join(": "))}`];
  }
  return report.findings.flatMap(({ description, evidence, id, location, severity }) => [
    `- ${severity} ${oneLine(id)} at ${oneLine(location)}, from ${report.name}: ${oneLine(description)}`,
    ...indented(evidence),
  ]);
}

const REVIEW_STATUS = {
  advisory: "AI review is done, with findings that do not block",
  findings: "AI review found problems to fix",
  "needs-decision": "AI review has no rounds left: ask the user to decide on the findings",
  off: "AI review is off for this item",
  passed: "AI review passed",
  "provider-failure": "AI review could not run",
} as const;

export function reviewText(result: Review & { readonly next: string | null }): string {
  const { next, status } = result;
  const round = "round" in result && status !== "needs-decision" ? `, round ${result.round}` : "";
  const reports =
    status === "off"
      ? []
      : "previous" in result
        ? (result.previous?.reports ?? [])
        : result.reports;
  return textOf([
    `${REVIEW_STATUS[status]}${round}`,
    ...reports.flatMap(reportLines),
    ...nextLine(next),
  ]);
}

export function showText(result: Awaited<ReturnType<typeof workShow>>): string {
  const { assignee, owner, pendingQuestions = [], record, workFile } = result;
  const title = workFile?.title ?? null;
  const running = { false: ", which is stopped", null: ", which may be running", true: "" };
  return textOf([
    `${name(result)}${title === null ? "" : `: ${oneLine(title)}`}`,
    workFile === null
      ? "Work file: none on the default branch"
      : `Work file: ${workFile.path}, ${oneLine(workFile.status ?? "without a status")}`,
    `Crew: ${owner ?? "unknown"}`,
    `State: ${
      record === null || record.state === "recorded"
        ? "not started"
        : record.state === "finished"
          ? `closed as ${finish(record)}`
          : record.state
    }`,
    ...(record?.block == null
      ? []
      : [
          `Blocked: ${oneLine(record.block.reason)}`,
          ...(record.block.owner === null ? [] : [`For ${record.block.owner} to clear`]),
        ]),
    ...(record?.parent == null ? [] : [`Parent: ${record.parent.repository}:${record.parent.id}`]),
    ...(assignee === null ? [] : [`Session: ${assignee.session}${running[`${assignee.running}`]}`]),
    ...worktreeLines(result),
    ...(pendingQuestions.length === 0
      ? []
      : [`Waits for the answer to: ${pendingQuestions.join(", ")}`]),
  ]);
}

/** The payload fields of the work events that say more than the event's kind, in this order. */
const EVENT_FIELDS = ["session", "status", "successors", "reason", "summary", "evidence"];

export function historyText(result: ReturnType<typeof workHistoryOf>): string {
  return textOf([
    `${counted(result.events.length, "event")} of ${name(result)}`,
    ...result.events.map(({ actor, at, kind, payload }) => {
      const details = EVENT_FIELDS.flatMap((field) => {
        const value = payload[field];
        return value == null ? [] : [Array.isArray(value) ? value.join(", ") : String(value)];
      });
      const by = actor === null ? "" : ` by ${actor}`;
      const said = details.length === 0 ? "" : `: ${oneLine(details.join("; "))}`;
      return `- ${at} ${kind.replace("work.", "")}${by}${said}`;
    }),
  ]);
}

export function syncText(result: SyncResult): string {
  const { items, newJournal, repository, resolved } = result;
  return textOf([
    `Synced ${counted(items, "work item").toLowerCase()} of ${repository}`,
    ...(newJournal === null ? [] : ["The shared journal was restarted from these items"]),
    ...(resolved.length === 0 ? [] : [`Settled: ${resolved.join(", ")}`]),
    ...unsyncedLines(repository, result),
  ]);
}

interface ListedItem extends Item {
  readonly assignee: { readonly running: boolean | null; readonly session: string } | null;
  readonly blocked: boolean;
  readonly closedAt: string | null;
  readonly milestone: string;
  readonly title: string | null;
}

/** One line per item, then what could not be read and whether other apps are left out. */
export function listText(result: {
  readonly complete: boolean;
  readonly items: readonly ListedItem[];
  readonly [otherApps]: boolean;
}): string {
  return textOf([
    counted(result.items.length, "work item"),
    ...result.items.map((item) => {
      const { assignee, blocked, closedAt, milestone, title } = item;
      const facts = [
        milestone,
        ...(closedAt === null ? [] : [closedAt.slice(0, 10)]),
        ...(blocked ? ["blocked"] : []),
        ...(assignee === null
          ? []
          : [`${assignee.session}${assignee.running === false ? " (stopped)" : ""}`]),
      ];
      return `- ${name(item)} ${facts.join(", ")}: ${oneLine(title ?? "untitled")}`;
    }),
    ...(result.complete ? [] : ["Incomplete: an app or the store could not be read"]),
    ...(result[otherApps] ? ["Only this app's items; --all lists every app's"] : []),
  ]);
}
