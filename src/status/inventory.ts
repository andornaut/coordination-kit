// Every configured app's work items: each work file on its app's default branch joined with its
// store record, the inventory `work list` reads, with one work-file read per app and one read of
// the store. Read-only; it reads no Git history.
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, refTip } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import type { WorkRecord } from "../store/work-records/work.ts";
import { type App, appNamed, defaultBranchRef, listApps } from "../work/apps.ts";
import { committedWorkFiles, summarizedItems } from "../work/committed.ts";
import { errorText } from "../work/failure.ts";
import { fieldIds, type FrontMatterValue, parseFrontMatter } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

/** The error that made the store unavailable, kept out of the JSON report. */
export const inventoryStoreFailure = Symbol("inventoryStoreFailure");

interface AppStatus {
  readonly app: string;
  readonly name: string;
  readonly path: string;
  readonly checkout: string | null;
  readonly crews: readonly string[];
  readonly status: "available" | "unavailable";
  readonly reason: string | null;
  /** The default branch's commit; null without one. */
  readonly main: string | null;
}

/** An item's milestone: its work file's status, advanced by its store record. */
type Milestone =
  | "proposed"
  | "approved"
  | "in-progress"
  | "ready"
  | "done"
  | "declined"
  | "cancelled"
  | "superseded";

/** Milestones after which an item needs nothing more. */
export const CLOSED: ReadonlySet<string> = new Set(["done", "declined", "cancelled", "superseded"]);

export interface InventoryItem {
  readonly app: string;
  readonly id: string;
  readonly title: string | null;
  /** The work file's owner, else the owner the store recorded. */
  readonly owner: string | null;
  readonly milestone: Milestone;
  readonly blocked: boolean;
  /** When the store recorded the item's close; null while open or closed only in its work file. */
  readonly closedAt: string | null;
  /** The released commit `work close` recorded; null otherwise. */
  readonly commit: string | null;
  /** The session the item is assigned to, or null. */
  readonly assignee: string | null;
  /** Whether a session ever took the item. */
  readonly started: boolean;
}

/** Every configured app's items, open and closed, by app and ID. */
export interface WorkInventory {
  readonly store: StoreWorkSnapshot["state"];
  readonly apps: readonly AppStatus[];
  readonly items: readonly InventoryItem[];
  readonly [inventoryStoreFailure]?: unknown;
}

function text(value: FrontMatterValue | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * The milestone, first match wins: the store's close, a supersession (the work file's status or an
 * active work file whose `supersedes` names the item), the work file's closing status, then the
 * store's ready or start, then `approved`, else `proposed`.
 */
function milestone(
  status: string | null,
  record: WorkRecord | null,
  superseded: boolean,
): Milestone {
  if (record?.finishedStatus != null) {
    return record.finishedStatus;
  }
  if (status === "superseded" || superseded) {
    return "superseded";
  }
  if (status === "done" || status === "declined" || status === "cancelled") {
    return status;
  }
  if (record?.readyAt != null) {
    return "ready";
  }
  if (record?.startedAt != null) {
    return "in-progress";
  }
  return status === "approved" ? "approved" : "proposed";
}

function inventoryItem(
  app: string,
  id: string,
  record: WorkRecord | null,
  work: {
    title: string | null;
    owner: string | null;
    status: string | null;
    superseded: boolean;
  },
): InventoryItem {
  const state = milestone(work.status, record, work.superseded);
  const closed = CLOSED.has(state);
  return {
    app,
    assignee: record?.assignee?.session ?? null,
    blocked: !closed && record?.block != null,
    closedAt: closed ? (record?.finishedAt ?? null) : null,
    commit: record?.commit ?? null,
    id,
    milestone: state,
    owner: work.owner ?? record?.owner ?? null,
    started: record?.startedAt != null,
    title: work.title,
  };
}

/** One item per work file on the app's default branch, with its store record. */
function appItems(
  git: GitRunner,
  app: App,
  storeWork: Pick<StoreWorkSnapshot, "records">,
): InventoryItem[] {
  const works = [...committedWorkFiles(git, app)]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([stem, body]) => {
      const fields = parseFrontMatter(body)?.fields ?? {};
      return { fields, id: text(fields.id) ?? stem };
    });
  const supersededBy = new Set<string>();
  // A proposed file supersedes once a take started its item: the take approves it.
  const started = (id: string) => storeWork.records.get(`${app.id}\n${id}`)?.startedAt != null;
  for (const { fields, id } of works) {
    const status = text(fields.status) ?? "proposed";
    if (!["declined", "cancelled"].includes(status) && (status !== "proposed" || started(id))) {
      for (const id of fieldIds(fields.supersedes)) {
        supersededBy.add(id);
      }
    }
  }
  return works.map(({ fields, id }) =>
    inventoryItem(app.id, id, storeWork.records.get(`${app.id}\n${id}`) ?? null, {
      owner: workOwner(app, fields),
      status: text(fields.status),
      superseded: supersededBy.has(id),
      title: text(fields.title),
    }),
  );
}

function readApp(
  git: GitRunner,
  app: App,
  storeWork: StoreWorkSnapshot,
): { readonly status: AppStatus; readonly items: InventoryItem[] } {
  const base: AppStatus = {
    app: app.id,
    checkout: app.checkout,
    crews: app.crews,
    main: null,
    name: app.name,
    path: app.path,
    reason: app.reason,
    status: "unavailable",
  };
  if (app.reason !== null || app.checkout === null) {
    return { items: [], status: base };
  }
  try {
    const main = refTip(git, app.checkout, defaultBranchRef(app)) ?? null;
    const items = main === null ? [] : appItems(git, app, storeWork);
    return { items, status: { ...base, main, reason: null, status: "available" } };
  } catch (error) {
    return {
      items: [],
      status: { ...base, reason: errorText(error) },
    };
  }
}

/** `layout` with only the apps that `selected` names. */
function layoutOf(layout: Layout, selected: ReadonlySet<string>): Layout {
  const { config } = layout;
  const apps = Object.fromEntries(Object.entries(config.apps).filter(([id]) => selected.has(id)));
  return { ...layout, config: { ...config, apps } };
}

/**
 * The items, open and closed, of every configured app or of those that `selected` names, and the
 * store records without a work file, other than those the app's summaries cover.
 */
export function collectInventory(
  git: GitRunner,
  root: string,
  {
    apps: selected,
    storeWork: snapshot,
  }: { readonly apps?: ReadonlySet<string>; readonly storeWork?: StoreWorkSnapshot } = {},
): WorkInventory {
  const layout = loadLayout(root);
  const apps = listApps(
    git,
    selected === undefined ? layout : layoutOf(layout, selected),
    journalRenames(layout),
  );
  const named = (name: string) => {
    try {
      return appNamed(apps, name);
    } catch {
      return undefined;
    }
  };
  const storeWork = snapshot ?? readStoreWork(layout);
  const reports = apps.map((app) => readApp(git, app, storeWork));
  const listed = new Set(
    reports.flatMap(({ items }) => items.map(({ app, id }) => `${app}\n${id}`)),
  );
  // A record whose work file left the default branch without a summary that covers it, or whose app
  // cannot be read or is not configured. An app that is not configured, as after `app remove`, lists
  // only its started and unfinished records, and nothing when apps are selected.
  const summarized = summarizedItems(git);
  const recordOnly = [...storeWork.records.values()].flatMap((record) => {
    const configured = named(record.repository);
    const app = configured?.id ?? record.repository;
    const live = record.startedAt != null && record.finishedAt == null;
    return listed.has(`${app}\n${record.id}`) ||
      (configured === undefined
        ? selected !== undefined || !live
        : summarized(configured, record.id))
      ? []
      : [
          inventoryItem(app, record.id, record, {
            owner: null,
            status: null,
            superseded: false,
            title: null,
          }),
        ];
  });
  const items = [...reports.flatMap(({ items }) => items), ...recordOnly].sort(
    (left, right) =>
      (left.app < right.app ? -1 : left.app > right.app ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  return {
    apps: reports.map(({ status }) => status),
    items,
    store: storeWork.state,
    ...(storeWork.failure === undefined ? {} : { [inventoryStoreFailure]: storeWork.failure }),
  };
}

/** True when the store or any selected app could not be read. */
export function incomplete(report: {
  readonly store: WorkInventory["store"];
  readonly apps: readonly AppStatus[];
}): boolean {
  return (
    report.store.status === "unavailable" || report.apps.some((app) => app.status === "unavailable")
  );
}
