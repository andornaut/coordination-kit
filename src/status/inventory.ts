// Every configured project's work items: each work file on its project's default branch joined with
// its store record, the inventory `work list` reads, with one work-file read per project and one
// read of the store. Read-only; it reads no Git history.
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, refTip } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import type { WorkRecord } from "../store/work-records/work.ts";
import { committedWorkFiles, summarizedItems } from "../work/committed.ts";
import { errorText } from "../work/failure.ts";
import { defaultBranchRef, listProjects, type Project, projectNamed } from "../work/projects.ts";
import { fieldIds, type FrontMatterValue, parseFrontMatter } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

/** The error that made the store unavailable, kept out of the JSON report. */
export const inventoryStoreFailure = Symbol("inventoryStoreFailure");

interface ProjectStatus {
  readonly project: string;
  readonly name: string;
  readonly path: string;
  readonly checkout: string | null;
  readonly roles: readonly string[];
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
  readonly project: string;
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

/** Every configured project's items, open and closed, by project and ID. */
export interface WorkInventory {
  readonly store: StoreWorkSnapshot["state"];
  readonly projects: readonly ProjectStatus[];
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
  project: string,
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
    assignee: record?.assignee?.session ?? null,
    blocked: !closed && record?.block != null,
    closedAt: closed ? (record?.finishedAt ?? null) : null,
    commit: record?.commit ?? null,
    id,
    milestone: state,
    owner: work.owner ?? record?.owner ?? null,
    project,
    started: record?.startedAt != null,
    title: work.title,
  };
}

/** One item per work file on the project's default branch, with its store record. */
function projectItems(
  git: GitRunner,
  project: Project,
  storeWork: Pick<StoreWorkSnapshot, "records">,
): InventoryItem[] {
  const works = [...committedWorkFiles(git, project)]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([stem, body]) => {
      const fields = parseFrontMatter(body)?.fields ?? {};
      return { fields, id: text(fields.id) ?? stem };
    });
  const supersededBy = new Set<string>();
  // A proposed file supersedes once a take started its item: the take approves it.
  const started = (id: string) => storeWork.records.get(`${project.id}\n${id}`)?.startedAt != null;
  for (const { fields, id } of works) {
    const status = text(fields.status) ?? "proposed";
    if (!["declined", "cancelled"].includes(status) && (status !== "proposed" || started(id))) {
      for (const id of fieldIds(fields.supersedes)) {
        supersededBy.add(id);
      }
    }
  }
  return works.map(({ fields, id }) =>
    inventoryItem(project.id, id, storeWork.records.get(`${project.id}\n${id}`) ?? null, {
      owner: workOwner(project, fields),
      status: text(fields.status),
      superseded: supersededBy.has(id),
      title: text(fields.title),
    }),
  );
}

function readProject(
  git: GitRunner,
  project: Project,
  storeWork: StoreWorkSnapshot,
): { readonly status: ProjectStatus; readonly items: InventoryItem[] } {
  const base: ProjectStatus = {
    checkout: project.checkout,
    main: null,
    name: project.name,
    path: project.path,
    project: project.id,
    reason: project.reason,
    roles: project.roles,
    status: "unavailable",
  };
  if (project.reason !== null || project.checkout === null) {
    return { items: [], status: base };
  }
  try {
    const main = refTip(git, project.checkout, defaultBranchRef(project)) ?? null;
    const items = main === null ? [] : projectItems(git, project, storeWork);
    return { items, status: { ...base, main, reason: null, status: "available" } };
  } catch (error) {
    return {
      items: [],
      status: { ...base, reason: errorText(error) },
    };
  }
}

/** `layout` with only the projects that `selected` names. */
function layoutOf(layout: Layout, selected: ReadonlySet<string>): Layout {
  const { config } = layout;
  const projects = Object.fromEntries(
    Object.entries(config.projects).filter(([id]) => selected.has(id)),
  );
  return { ...layout, config: { ...config, projects } };
}

/**
 * The items, open and closed, of every configured project or of those that `selected` names, and
 * the store records without a work file, other than those the project's summaries cover.
 */
export function collectInventory(
  git: GitRunner,
  root: string,
  {
    projects: selected,
    storeWork: snapshot,
  }: { readonly projects?: ReadonlySet<string>; readonly storeWork?: StoreWorkSnapshot } = {},
): WorkInventory {
  const layout = loadLayout(root);
  const projects = listProjects(
    git,
    selected === undefined ? layout : layoutOf(layout, selected),
    journalRenames(layout),
  );
  const named = (name: string) => {
    try {
      return projectNamed(projects, name);
    } catch {
      return undefined;
    }
  };
  const storeWork = snapshot ?? readStoreWork(layout);
  const reports = projects.map((project) => readProject(git, project, storeWork));
  const listed = new Set(
    reports.flatMap(({ items }) => items.map(({ id, project }) => `${project}\n${id}`)),
  );
  // A record whose work file left the default branch without a summary that covers it, or whose
  // project cannot be read or is not configured. A project that is not configured, as after
  // `project remove`, lists only its started and unfinished records, and nothing when projects are
  // selected.
  const summarized = summarizedItems(git);
  const recordOnly = [...storeWork.records.values()].flatMap((record) => {
    const configured = named(record.repository);
    const project = configured?.id ?? record.repository;
    const live = record.startedAt != null && record.finishedAt == null;
    return listed.has(`${project}\n${record.id}`) ||
      (configured === undefined
        ? selected !== undefined || !live
        : summarized(configured, record.id))
      ? []
      : [
          inventoryItem(project, record.id, record, {
            owner: null,
            status: null,
            superseded: false,
            title: null,
          }),
        ];
  });
  const items = [...reports.flatMap(({ items }) => items), ...recordOnly].sort(
    (left, right) =>
      (left.project < right.project ? -1 : left.project > right.project ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  return {
    items,
    projects: reports.map(({ status }) => status),
    store: storeWork.state,
    ...(storeWork.failure === undefined ? {} : { [inventoryStoreFailure]: storeWork.failure }),
  };
}

/** True when the store or any selected project could not be read. */
export function incomplete(report: {
  readonly store: WorkInventory["store"];
  readonly projects: readonly ProjectStatus[];
}): boolean {
  return (
    report.store.status === "unavailable" ||
    report.projects.some((project) => project.status === "unavailable")
  );
}
