// Every configured project's work items: each work file that `itemFiles.ts` finds joined with its store
// record, the inventory `work list` reads, with two reads of work files per project, however many
// branches it has, and one read of the store. Read-only; it reads Git history only for an open item
// whose needed review passed.
import type { Problem } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { GitError, type GitRunner, refTip } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import type { Author } from "../store/work-records/author.ts";
import type { WorkRecord } from "../store/work-records/work.ts";
import { parseWorkFile, summarizedItems } from "../work/committed.ts";
import { errorText } from "../work/failure.ts";
import { itemWorkFiles, unreadableBranch } from "../work/itemFiles.ts";
import { needs, planOf } from "../work/needs.ts";
import { defaultBranchRef, listProjects, type Project, projectNamed } from "../work/projects.ts";
import { type ReviewState, reviewState } from "../work/review.ts";
import {
  fieldIds,
  type FrontMatterValue,
  parseFrontMatter,
  type PlanState,
} from "../workfiles/files.ts";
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

function projectStatus(project: Project): ProjectStatus {
  return {
    checkout: project.checkout,
    main: null,
    name: project.name,
    path: project.path,
    project: project.id,
    reason: project.reason,
    roles: project.roles,
    status: "unavailable",
  };
}

/** An item's milestone: its work file's status, advanced by its store record. */
type Milestone = "proposed" | "approved" | "in-progress" | "done" | "cancelled" | "superseded";

/** Milestones after which an item needs nothing more. */
export const CLOSED: ReadonlySet<string> = new Set(["done", "cancelled", "superseded"]);

export interface InventoryItem {
  readonly project: string;
  readonly id: string;
  readonly title: string | null;
  /** The work file's owner, else the owner the store recorded. */
  readonly owner: string | null;
  readonly milestone: Milestone;
  readonly blocked: boolean;
  /** The state of the plan that an open item needs; null when it needs none. */
  readonly plan: PlanState | null;
  /** The state of the review that an open item needs; null when it needs none or the store is unavailable. */
  readonly review: ReviewState | null;
  /** Whether the open item needs a pull request, else null. */
  readonly pr: "required" | null;
  /** When the store recorded the item's close; null while open or closed only in its work file. */
  readonly closedAt: string | null;
  /** The released commit `work close` recorded; null otherwise. */
  readonly commit: string | null;
  /** The session the item is assigned to, or null. */
  readonly assignee: string | null;
  /** Whether a session ever took the item. */
  readonly started: boolean;
  /** The Git author of the start, or null. */
  readonly startedBy: Author | null;
}

/** Takes the item whose work file on its own branch cannot be read, and why. */
type Warn = (id: string, error: unknown) => void;

/** Every configured project's items, open and closed, by project and ID. */
export interface WorkInventory {
  readonly store: StoreWorkSnapshot["state"];
  readonly projects: readonly ProjectStatus[];
  readonly items: readonly InventoryItem[];
  /** The items left out because the work file on their own branch cannot be read. */
  readonly warnings: readonly Problem[];
  readonly [inventoryStoreFailure]?: unknown;
}

function text(value: FrontMatterValue | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * The milestone, first match wins: the store's close, a supersession (the work file's status or an
 * active work file whose `supersedes` names the item), the work file's closing status, then the
 * store's start, then `approved`, else `proposed`.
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
  if (status === "done" || status === "cancelled") {
    return status;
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
    plan: null,
    pr: null,
    project,
    review: null,
    started: record?.startedAt != null,
    startedBy: record?.startedBy ?? null,
    title: work.title,
  };
}

/**
 * The state of the review that an item needs, or null. A pass that Git cannot compare with the item's
 * branch, as one without common history, is `outdated`, so that one branch hides no other item.
 */
function listedReview(...args: Parameters<typeof reviewState>): ReviewState | null {
  try {
    return reviewState(...args)?.state ?? null;
  } catch (error) {
    if (
      error instanceof GitError ||
      (error instanceof StoreError && error.code === "project-git-failed")
    ) {
      return "outdated";
    }
    throw error;
  }
}

/**
 * The work files of the project, by ID. One that is not valid refuses on the default branch. On an
 * item's own it must not hide the others, so `warn` gets it, as it gets a branch that Git cannot read.
 */
function parsedFiles(git: GitRunner, project: Project, warn: Warn) {
  const { files, unreadable } = itemWorkFiles(git, project);
  for (const id of unreadable) {
    warn(id, unreadableBranch(project, id));
  }
  return [...files]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([id, { branch, main, text }]) => {
      try {
        const file = parseWorkFile(project, id, text, branch, main !== undefined);
        return [{ file, id, main }];
      } catch (error) {
        if (branch === project.branch) {
          throw error;
        }
        warn(id, error);
        return main === undefined ? [] : [{ file: parseWorkFile(project, id, main), id, main }];
      }
    });
}

/** One item per work file of the project, with its store record. */
function projectItems(
  git: GitRunner,
  layout: Layout,
  project: Project,
  storeWork: StoreWorkSnapshot,
  warn: Warn,
): InventoryItem[] {
  const works = parsedFiles(git, project, warn);
  const supersededBy = new Set<string>();
  // A proposed file supersedes once a take started its item: the take approves it. Only the one on the
  // default branch does.
  const started = (id: string) => storeWork.records.get(`${project.id}\n${id}`)?.startedAt != null;
  for (const { id, main } of works) {
    const fields = main === undefined ? {} : (parseFrontMatter(main)?.fields ?? {});
    const status = text(fields.status) ?? "proposed";
    if (status !== "cancelled" && (status !== "proposed" || started(id))) {
      for (const id of fieldIds(fields.supersedes)) {
        supersededBy.add(id);
      }
    }
  }
  return works.map(({ file, id }) => {
    const { fields } = file;
    const record = storeWork.records.get(`${project.id}\n${id}`) ?? null;
    const item = inventoryItem(project.id, id, record, {
      owner: workOwner(project, fields),
      status: file.status,
      superseded: supersededBy.has(id),
      title: text(fields.title),
    });
    if (CLOSED.has(item.milestone)) {
      return item;
    }
    const review =
      storeWork.state.status === "unavailable"
        ? null
        : listedReview({ git, layout }, { file, id, project }, record);
    return {
      ...item,
      plan: planOf(layout, { file, project }, record),
      pr: needs(layout, { file, project }, record, "pr") ? "required" : null,
      review,
    };
  });
}

/** A store record whose committed work file cannot be joined to the inventory. */
function recordOnlyItem(record: WorkRecord, project: string = record.repository): InventoryItem {
  return inventoryItem(project, record.id, record, {
    owner: null,
    status: null,
    superseded: false,
    title: null,
  });
}

function byProjectAndId(left: InventoryItem, right: InventoryItem): number {
  return (
    (left.project < right.project ? -1 : left.project > right.project ? 1 : 0) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function readProject(
  git: GitRunner,
  layout: Layout,
  project: Project,
  storeWork: StoreWorkSnapshot,
  warn: Warn,
): { readonly status: ProjectStatus; readonly items: InventoryItem[] } {
  const base = projectStatus(project);
  if (project.reason !== null || project.checkout === null) {
    return { items: [], status: base };
  }
  try {
    const main = refTip(git, project.checkout, defaultBranchRef(project)) ?? null;
    const items = main === null ? [] : projectItems(git, layout, project, storeWork, warn);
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
  const storeWork = snapshot ?? readStoreWork(layout);
  const renames = journalRenames(layout);
  const projects = listProjects(
    git,
    selected === undefined ? layout : layoutOf(layout, selected),
    storeWork.state.status === "unavailable" ? undefined : renames,
  );
  const named = (name: string) => {
    try {
      return projectNamed(projects, name);
    } catch (error) {
      if (error instanceof StoreError && error.code === "project-unknown") {
        return undefined;
      }
      throw error;
    }
  };
  const names = new Map<string, Project | undefined>();
  let renameFailure: { readonly error: unknown } | undefined;
  // Resolve every record name before joining items, so a rename failure uses the project channel.
  for (const record of storeWork.records.values()) {
    if (names.has(record.repository)) {
      continue;
    }
    try {
      names.set(record.repository, named(record.repository));
    } catch (error) {
      renameFailure = { error };
      break;
    }
  }
  if (renameFailure !== undefined) {
    // Without renames no store-to-project join is complete. Retain records under their recorded
    // names; a selected report can include only names it can still assign to a selected project.
    const items = [...storeWork.records.values()]
      .filter((record) => selected === undefined || selected.has(record.repository))
      .map((record) => recordOnlyItem(record))
      .sort(byProjectAndId);
    const reason = errorText(renameFailure.error);
    const failure = storeWork.failure === undefined ? renameFailure.error : storeWork.failure;
    return {
      items,
      projects: projects.map((project): ProjectStatus => ({
        ...projectStatus(project),
        reason,
        status: "unavailable",
      })),
      store: storeWork.state,
      warnings: [],
      ...(failure === undefined ? {} : { [inventoryStoreFailure]: failure }),
    };
  }
  const warnings: Problem[] = [];
  const reports = projects.map((project) =>
    readProject(git, layout, project, storeWork, (id, error) => {
      warnings.push({
        code: "work-file-invalid",
        message: error instanceof ReasonedStoreError ? error.reason : errorText(error),
        subject: `${project.id}:${id}`,
      });
    }),
  );
  const listed = new Set(
    reports.flatMap(({ items }) => items.map(({ id, project }) => `${project}\n${id}`)),
  );
  // A record whose work file left the default branch without a summary that covers it, or whose
  // project cannot be read or is not configured. A project that is not configured, as after
  // `project remove`, lists only its started and unfinished records, and nothing when projects are
  // selected.
  const summaryProblems = new Map<string, unknown>();
  const summarized = summarizedItems(git, (project, error) => {
    if (!summaryProblems.has(project.id)) {
      summaryProblems.set(project.id, error);
    }
  });
  const recordOnly = [...storeWork.records.values()].flatMap((record) => {
    const configured = names.get(record.repository);
    const project = configured?.id ?? record.repository;
    const live = record.startedAt != null && record.finishedAt == null;
    return listed.has(`${project}\n${record.id}`) ||
      (configured === undefined
        ? selected !== undefined || !live
        : summarized(configured, record.id))
      ? []
      : [recordOnlyItem(record, project)];
  });
  const items = [...reports.flatMap(({ items }) => items), ...recordOnly].sort(byProjectAndId);
  const reported = reports.map(({ status }): ProjectStatus => {
    const error = summaryProblems.get(status.project);
    return error === undefined || status.status === "unavailable"
      ? status
      : { ...status, main: null, reason: errorText(error), status: "unavailable" };
  });
  return {
    items,
    projects: reported,
    store: storeWork.state,
    warnings,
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
