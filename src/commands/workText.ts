// The text forms of the `work` verbs: what happened to the named item, then the next command.
import { join } from "node:path";

import { itemName } from "../core/address.ts";
import type { Problem, Rendered } from "../core/cli/io.ts";
import {
  counted,
  nextLine,
  oneLine,
  problemLine,
  textOf,
  titled,
  withCauses,
} from "../core/cli/text.ts";
import { authorText, recordedAuthor } from "../store/work-records/author.ts";
import type { SyncNote, SyncResult } from "../work/journalSync.ts";
import {
  planFile,
  planSteps,
  reviewNeed,
  type workBlock,
  type workClose,
  type workDrop,
  type workHistoryOf,
  type workReview,
  type workShow,
  type workTake,
  type workUnblock,
} from "../work/live.ts";
import type { workNew } from "../work/new.ts";
import { landing, openingSteps } from "../work/pullRequest.ts";
import { REVIEW_NEEDS, type ReviewState } from "../work/review.ts";
import type { PlanState } from "../workfiles/files.ts";
import type { Asked } from "./args.ts";
import { type SessionLookup, shownSession } from "./sessionLookup.ts";

/** The one project of several whose items `work list` shows, or null; kept out of the JSON report. */
export const onlyProject = Symbol("onlyProject");

/** The checkout that holds the item's work file, null for one on the item's branch; kept out of the JSON report. */
export const checkout = Symbol("checkout");

/** Who else started an item, as `work show` and `work list` name them; kept out of the JSON. */
export const starter = Symbol("starter");

/** The start of a commit ID, enough to name it to Git. */
const short = (commit: string) => commit.slice(0, 12);

/** What the store closed an item as, and the commit that released it. */
function finish(record: {
  readonly commit: string | null;
  readonly finishedStatus: string | null;
}) {
  return `${record.finishedStatus}${record.commit === null ? "" : `, released by commit ${short(record.commit)}`}`;
}

/** What an item waits for before it is built, or null. */
export const planFact = (plan: PlanState | null): string | null =>
  plan === "missing"
    ? "needs a plan"
    : plan === "written"
      ? "plan waits for the user's approval"
      : null;

/** What an item waits for before it is closed, or null. A pass that no longer covers the change is none. */
export const reviewFact = (review: ReviewState | null): string | null =>
  review === null || review === "passed"
    ? null
    : review === "changes-required"
      ? "review requires changes"
      : "needs a review";

type Item = { readonly project: string; readonly id: string };
type Synced = { readonly sync: SyncNote | null };
type Written = Awaited<ReturnType<typeof workDrop>> & Synced;

const name = ({ id, project }: Item) => itemName(project, id);

/** The items a sync left out, each with what settles it, as the causes of an incomplete sync. */
function unsyncedCauses(
  project: string,
  { conflicts, invalid }: Pick<SyncResult, "conflicts" | "invalid">,
) {
  return [
    ...conflicts.map((id) =>
      problemLine(
        "error",
        itemName(project, id),
        `the local and the published item differ: work sync ${project} --resolve ${id}=local, or ${id}=published`,
        "work-journal-conflict",
      ),
    ),
    ...invalid.map(({ code, id, message }) =>
      problemLine("error", itemName(project, id), `not synced: ${message}`, code),
    ),
  ];
}

/** The note of a change whose sync waits for the next work command; it is recorded and not lost. */
function syncLines(sync: SyncNote | null): string[] {
  if (sync === null || !("code" in sync) || sync.status !== "pending") {
    return [];
  }
  const cause = `${sync.code}${sync.reason === undefined ? "" : `: ${oneLine(sync.reason)}`}`;
  return [`Recorded here; the next work command shares it (${cause})`];
}

/** Why the sync after a change did not share it; nothing when it synced, waits or is off. */
function syncCauses(project: string, sync: SyncNote | null): string[] {
  if (sync === null || sync.status === "synced" || sync.status === "pending") {
    return [];
  }
  return "code" in sync
    ? [
        problemLine(
          "error",
          project,
          `recorded here but not shared: ${sync.reason ?? sync.code}`,
          sync.code,
        ),
      ]
    : unsyncedCauses(project, sync);
}

const noticeLine = (recipient: string) => `Sent ${recipient} a message about it`;

/** The text of a change: its line, then the notice, the sync and the next command. */
function changed(result: Written, line: string): Rendered {
  const { next, notice, project, sync } = result;
  return withCauses(
    [
      line,
      ...(notice === undefined ? [] : [noticeLine(notice.recipient)]),
      ...syncLines(sync),
      ...nextLine(next),
    ],
    syncCauses(project, sync),
  );
}

export function newText(result: Awaited<ReturnType<typeof workNew>> & Synced): Rendered {
  const { branch, next, path, project, status, sync } = result;
  return withCauses(
    [
      `Wrote ${name(result)}, ${status}, to ${path}`,
      ...syncLines(sync),
      ...nextLine(`commit the file on branch ${branch}, then ${next}`),
    ],
    syncCauses(project, sync),
  );
}

type Changed = Pick<Awaited<ReturnType<typeof workTake>>, "id" | "next" | "pr" | "workFile">;

type Placed = Pick<Awaited<ReturnType<typeof workTake>>, "assignee" | "branch" | "worktree">;

function worktreeLines({ branch, worktree }: Placed): string[] {
  return worktree !== null
    ? [`Worktree: ${worktree.path}${worktree.dirty ? ", with uncommitted changes" : ""}`]
    : branch !== null
      ? [`Branch: ${branch}, without a worktree`]
      : [];
}

/**
 * The next step, with what `work review` and `work close` need before it: the commit of the change,
 * and the push of the finished work file, or the merge of the pull request `pr` with it.
 */
function afterChange({ id, next, pr, workFile }: Changed): string | null {
  const { path } = workFile;
  if (next?.startsWith("work review ") === true) {
    return `commit the finished change, then ${next}`;
  }
  return next?.startsWith("work close ") === true
    ? pr === null
      ? `push status: done in ${path} on the default branch, then ${next}`
      : `${landing(pr, path, id)}, then ${next}`
    : next?.startsWith("work take ") === true && pr?.open.length === 0
      ? `commit the first change on branch ${id}, then ${next}`
      : next;
}

export function takeText(
  result: Awaited<ReturnType<typeof workTake>> & Synced,
  find: SessionLookup,
): Rendered {
  const { assignee, duplicate, next, notice, plan, pr, project, review, sync, warnings, workFile } =
    result;
  const taker = shownSession(find, assignee!.session);
  const opening = openingSteps(pr, `work take ${name(result)}`);
  const steps =
    pr?.open.length === 2
      ? []
      : planSteps(plan, name(result), planFile(workFile, result.id, pr !== null), next!);
  const need = reviewNeed(review);
  return withCauses(
    [
      `${taker} ${duplicate ? "already has" : "has"} ${name(result)}`,
      ...(notice === undefined ? [] : [noticeLine(taker)]),
      ...worktreeLines(result),
      ...syncLines(sync),
      ...(need === null ? [] : [need]),
      ...(opening.length === 0
        ? []
        : [
            `It reaches branch ${pr!.base} through a pull request:`,
            ...opening.map((step, index) => `${index + 1}. ${step}`),
          ]),
      ...(steps.length > 0
        ? [
            "It needs an approved plan before you build it:",
            ...steps.map((step, index) => `${index + 1}. ${step}`),
          ]
        : pr?.open.length === 2
          ? []
          : nextLine(afterChange(result))),
    ],
    [
      ...warnings.map(({ code, message }) => problemLine("warning", name(result), message, code)),
      ...syncCauses(project, sync),
    ],
  );
}

export function dropText(result: Written): Rendered {
  const item = name(result);
  return changed(result, result.duplicate ? `No session has ${item}` : `Dropped ${item}`);
}

export function blockText(result: Awaited<ReturnType<typeof workBlock>> & Synced): Rendered {
  const { duplicate, record } = result;
  return changed(
    result,
    `${name(result)} is ${duplicate ? "already " : ""}blocked: ${oneLine(record.block!.reason)}`,
  );
}

export function unblockText(result: ReturnType<typeof workUnblock> & Synced): Rendered {
  const item = name(result);
  return changed(
    { ...result, next: afterChange(result) },
    result.duplicate ? `${item} is not blocked` : `Unblocked ${item}`,
  );
}

type Reviewed = Awaited<ReturnType<typeof workReview>>;

const findingLines = (findings: Reviewed["findings"]): string[] =>
  findings.flatMap(({ actual, condition, expected, id, location, severity }) => [
    `- ${severity} ${oneLine(id)} at ${oneLine(location)}: ${oneLine(condition)}`,
    `  Expected: ${oneLine(expected)}`,
    `  Actual: ${oneLine(actual)}`,
  ]);

export function reviewText(result: Reviewed): string {
  const { base, findings, head, id, next, pr, verdict } = result;
  const passed = verdict === "pass";
  const range = `${short(base)}..${short(head)}`;
  const count = counted(findings.length, "finding").toLowerCase();
  return textOf([
    `${passed ? "Pass" : "Changes required"}: ${name(result)}, ${range}, ${count}`,
    ...findingLines(findings),
    ...nextLine(
      passed
        ? pr === null
          ? `land it with status: done, then ${next}`
          : afterChange(result)
        : `commit the fixes on branch ${id}, then ${next}`,
    ),
  ]);
}

/** What the CI runs of an item that stays open did. */
const CI_OUTCOMES = {
  cancelled: "was cancelled",
  failed: "failed",
  passed: "passed",
  pending: "has not finished",
} as const;

export function closeText(result: Awaited<ReturnType<typeof workClose>> & Synced): Rendered {
  const item = name(result);
  if (!("ci" in result)) {
    const { duplicate, record } = result;
    return changed(
      result,
      duplicate ? `${item} is already closed` : `Closed ${item} as ${finish(record)}`,
    );
  }
  const { ci, commit, next, project, sync } = result;
  const released = short(commit);
  const where =
    ci.sha === commit
      ? `its released commit ${released}`
      : `the later commit ${short(ci.sha)}, as its released commit ${released} has no passing CI run,`;
  // Nothing was closed: the runs that did not pass are the causes.
  return withCauses(
    [...syncLines(sync), ...nextLine(`${next}, once CI passes`)],
    [
      problemLine("error", item, `stays open: CI on ${where} ${CI_OUTCOMES[ci.state]}`),
      ...ci.runs
        .filter(({ state }) => state !== "passed")
        .map((run) => problemLine("error", item, `CI run ${run.name}: ${run.state}`)),
      ...syncCauses(project, sync),
    ],
  );
}

export function showText(
  result: Awaited<ReturnType<typeof workShow>> & {
    readonly [checkout]: string | null;
    readonly [starter]: string | null;
  },
  find: SessionLookup,
): string {
  const { assignee, owner, plan, pr, record, review, workFile } = result;
  const title = workFile?.title ?? null;
  const running = { false: ", which is stopped", null: ", which may be running", true: "" };
  return textOf([
    `${name(result)}${title === null ? "" : `: ${oneLine(title)}`}`,
    workFile === null
      ? "Work file: none on the default branch"
      : `Work file: ${join(result[checkout] ?? "", workFile.path)}${
          result[checkout] === null ? ` on branch ${workFile.branch}` : ""
        }, ${oneLine(workFile.status ?? "without a status")}`,
    `Owner: ${owner ?? "unknown"}`,
    `State: ${
      record === null || record.state === "recorded"
        ? "not started"
        : record.state === "finished"
          ? `closed as ${finish(record)}`
          : record.state
    }`,
    ...(result[starter] === null ? [] : [`Started by: ${oneLine(result[starter])}`]),
    ...(plan === null
      ? []
      : plan === "approved"
        ? ["Plan: approved"]
        : [
            `Plan: ${plan === "missing" ? "missing" : "waits for the user's approval"}; ` +
              `work take ${name(result)} prints the steps`,
          ]),
    ...(review === null
      ? []
      : [
          review === "passed"
            ? `Review: passed at commit ${short(record!.review!.head)}`
            : `Review: ${REVIEW_NEEDS[review]}; run work review ${name(result)}`,
          ...(review === "changes-required" ? findingLines(record!.review!.findings) : []),
        ]),
    ...(pr === null ? [] : ["Pull request: needed; status shows its state"]),
    ...(record?.block == null
      ? []
      : [
          `Blocked: ${oneLine(record.block.reason)}`,
          ...(record.block.owner === null ? [] : [`For ${record.block.owner} to clear`]),
        ]),
    ...(record?.parent == null
      ? []
      : [`Parent: ${itemName(record.parent.repository, record.parent.id)}`]),
    ...(assignee === null
      ? []
      : [`Session: ${shownSession(find, assignee.session)}${running[`${assignee.running}`]}`]),
    ...worktreeLines(result),
  ]);
}

/** The payload fields of the work events that say more than the event's kind, in this order. */
const EVENT_FIELDS = [
  "session",
  "status",
  "successors",
  "reason",
  "verdict",
  "unreviewed",
  "summary",
  "evidence",
];

export function historyText(
  result: Awaited<ReturnType<typeof workHistoryOf>>,
  find: SessionLookup,
): string {
  const authors = result.events.map(({ payload }) => recordedAuthor(payload.author));
  return textOf([
    `${counted(result.events.length, "event")} of ${name(result)}`,
    ...result.events.map(({ actor, at, kind, payload }, index) => {
      const author = authors[index];
      const person = author === undefined ? "" : ` (${oneLine(authorText(author, authors))})`;
      const details = EVENT_FIELDS.flatMap((field) => {
        const value = payload[field];
        if (value == null) {
          return [];
        }
        const said = Array.isArray(value)
          ? value.map((id) => itemName(result.project, String(id))).join(", ")
          : String(value);
        return [field === "session" ? shownSession(find, said) : said];
      });
      const by = actor === null ? "" : ` by ${actor}`;
      const said = details.length === 0 ? "" : `: ${oneLine(details.join("; "))}`;
      return `- ${at} ${kind.replace("work.", "")}${by}${person}${said}`;
    }),
  ]);
}

export function syncText(result: SyncResult): Rendered {
  const { items, newJournal, repository, resolved } = result;
  return withCauses(
    [
      `Synced ${counted(items, "work item").toLowerCase()} of ${repository}`,
      ...(newJournal === null ? [] : ["The shared journal was restarted from these items"]),
      ...(resolved.length === 0
        ? []
        : [`Settled: ${resolved.map((id) => itemName(repository, id)).join(", ")}`]),
    ],
    unsyncedCauses(repository, result),
  );
}

interface ListedItem extends Item {
  readonly assignee: { readonly running: boolean | null; readonly session: string } | null;
  readonly blocked: boolean;
  readonly closedAt: string | null;
  readonly milestone: string;
  readonly plan: PlanState | null;
  readonly pr: "required" | null;
  readonly review: ReviewState | null;
  readonly title: string | null;
  readonly [starter]: string | null;
}

/** Each project and the store that could not be read, with its reason. */
function unread({ projects, store }: Pick<Listing, "projects" | "store">): string[] {
  const because = (reason?: string | null) => (reason == null ? "" : ` (${oneLine(reason)})`);
  return [
    ...projects
      .filter(({ status }) => status === "unavailable")
      .map(({ project, reason }) => `${project}${because(reason)}`),
    ...(store.status === "unavailable" ? [`the store${because(store.reason)}`] : []),
  ];
}

interface Listing {
  readonly projects: readonly {
    readonly project: string;
    readonly status: string;
    readonly reason: string | null;
  }[];
  readonly complete: boolean;
  readonly items: readonly ListedItem[];
  /** The TEXT the items match; absent or null for a list by state. */
  readonly query?: string | null;
  readonly store: { readonly status: string; readonly reason?: string };
  readonly warnings: readonly Problem[];
  readonly [onlyProject]: string | null;
}

/**
 * The count, with the TEXT the items match, one line per item, then what could not be read and
 * whether other projects are left out.
 */
export function listText(
  result: Listing,
  find: SessionLookup,
  { about, values: { state } }: Asked,
): string {
  const only = result[onlyProject];
  const noun = state === "closed" ? "closed work item" : "work item";
  const matching = result.query == null ? "" : ` matching ${JSON.stringify(result.query)}`;
  return textOf([
    `${titled(counted(result.items.length, noun), only ?? about)}${matching}`,
    ...result.items.map((item) => {
      const { assignee, blocked, closedAt, milestone, plan, pr, review, title } = item;
      const waits = [planFact(plan), reviewFact(review), pr && "needs a PR"].filter(
        (fact) => fact !== null,
      );
      const facts = [
        milestone,
        ...(closedAt === null ? [] : [closedAt.slice(0, 10)]),
        ...(blocked ? ["blocked"] : []),
        ...waits,
        ...(assignee === null
          ? []
          : [
              `${shownSession(find, assignee.session)}${assignee.running === false ? ", stopped" : ""}`,
            ]),
        ...(item[starter] === null ? [] : [`started by ${oneLine(item[starter])}`]),
      ];
      return `- ${name(item)} ${facts.join(", ")}: ${oneLine(title ?? "untitled")}`;
    }),
    ...(result.complete ? [] : [`Incomplete: could not read ${unread(result).join(", ")}`]),
    ...(only !== null ? ["Only this project's items; --all lists every project's"] : []),
    ...result.warnings.map(({ code, message, subject }) =>
      problemLine("warning", subject ?? "", message, code),
    ),
  ]);
}
