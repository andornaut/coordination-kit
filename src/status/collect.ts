// Every configured app's work items: each work file on its app's default branch joined with its
// store record, the inventory `work list` reads, with one work-file read per app and one read of
// the store. `status` reads only the store views. Both are read-only, and neither reads Git history.
import { basename } from "node:path";

import { isMalformedAddress, resolveTargets, splitRoleKey } from "../core/address.ts";
import type { Io } from "../core/cli/io.ts";
import { type Layout, loadLayout, rootApp } from "../core/configuration/layout.ts";
import { workspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import { type GitRunner, readFilesAt } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import type { HoldView, QuestionView } from "../store/decisions/questions.ts";
import type { UnreadMessage } from "../store/types.ts";
import type { WorkRecord } from "../store/work-records/work.ts";
import {
  type App,
  appNamed,
  appOfRoleKey,
  defaultBranchRef,
  listApps,
  workDirectory,
} from "../work/apps.ts";
import {
  CONVENTION_FILE,
  fieldIds,
  type FrontMatterValue,
  parseFrontMatter,
} from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

const STATUS_SCHEMA = 4;
/** The error that made the store unavailable, kept out of the JSON report. */
export const statusStoreFailure = Symbol("statusStoreFailure");

export class StatusUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusUsageError";
  }
}

interface AppStatus {
  readonly app: string;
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
export type Milestone =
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
  /** Whether the work file's `approved` names the user. */
  readonly userOriginated: boolean;
  /** The session the item is assigned to, or null. */
  readonly assignee: string | null;
  /** Whether a session ever took the item. */
  readonly started: boolean;
}

/** Every configured app's items, open and closed. */
export interface WorkInventory {
  readonly root: string;
  readonly store: StoreWorkSnapshot["state"];
  readonly apps: readonly AppStatus[];
  readonly items: readonly InventoryItem[];
  readonly [statusStoreFailure]?: unknown;
}

/** The `status` report: what needs attention, read from the store and the configuration. */
export interface StatusReport {
  readonly schema: typeof STATUS_SCHEMA;
  readonly root: string;
  readonly store: StoreWorkSnapshot["state"];
  /** `APP` for the whole app, `APP/ROLE` for one role; null for every app. */
  readonly filters: { readonly address: string | null };
  readonly pendingQuestions: readonly QuestionView[];
  readonly unread: readonly UnreadMessage[];
  readonly activeHolds: readonly HoldView[];
  readonly staleServers: StoreWorkSnapshot["staleServers"];
  /** False when a source, such as the store, could not be read and the report is partial. */
  readonly complete: boolean;
  /** Whether workspace wakes are paused (`wake pause`). */
  readonly wakes: { readonly paused: boolean };
}

interface StatusContext {
  readonly io: Pick<Io, "env">;
  readonly git: GitRunner;
}

function text(value: FrontMatterValue | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * The milestone, first match wins: the store's close, a supersession (the work file's status or an
 * active work file whose `supersedes` names the item), the work file's closing status, then the
 * store's ready or start, then `approved`, else `proposed`.
 */
export function milestone(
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
    approved: string | null;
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
    userOriginated: /^user\b/i.test(work.approved ?? ""),
  };
}

/** One item per work file on the app's default branch, with its store record. */
function appItems(
  git: GitRunner,
  app: App,
  storeWork: Pick<StoreWorkSnapshot, "records">,
): InventoryItem[] {
  const directory = workDirectory(app);
  const files = readFilesAt(git, app.checkout!, defaultBranchRef(app), directory);
  const works = [...files]
    // Work files sit directly in the work directory; subdirectories hold index pages.
    .filter(
      ([path]) =>
        path === `${directory}/${basename(path)}` &&
        path.endsWith(".md") &&
        basename(path) !== CONVENTION_FILE,
    )
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([path, body]) => {
      const fields = parseFrontMatter(body)?.fields ?? {};
      return { fields, id: text(fields.id) ?? basename(path, ".md") };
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
      approved: text(fields.approved),
      owner: workOwner(app, fields),
      status: text(fields.status),
      superseded: supersededBy.has(id),
      title: text(fields.title),
    }),
  );
}

/**
 * The items the store closes whose work files, read without the store, are open: another root,
 * which has no record of the close, would list them as open.
 */
export function storeClosedItems(
  git: GitRunner,
  app: App,
  records: StoreWorkSnapshot["records"],
): InventoryItem[] {
  const open = new Set(
    appItems(git, app, { records: new Map() })
      .filter((item) => !CLOSED.has(item.milestone))
      .map(({ id }) => id),
  );
  return appItems(git, app, { records }).filter(
    (item) => CLOSED.has(item.milestone) && open.has(item.id),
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
    main: null,
    name: app.name,
    path: app.path,
    reason: app.reason,
    roles: app.roles,
    status: "unavailable",
  };
  if (app.reason !== null || app.checkout === null) {
    return { items: [], status: base };
  }
  try {
    const main =
      git(app.checkout, ["for-each-ref", "--format=%(objectname)", defaultBranchRef(app)]).trim() ||
      null;
    const items = main === null ? [] : appItems(git, app, storeWork);
    return { items, status: { ...base, main, reason: null, status: "available" } };
  } catch (error) {
    return {
      items: [],
      status: { ...base, reason: error instanceof Error ? error.message : String(error) },
    };
  }
}

/** Every configured app's items, open and closed, and the store records without a work file. */
export function collectInventory(context: StatusContext, root: string): WorkInventory {
  const layout = loadLayout(root);
  const apps = listApps(context.git, layout, journalRenames(context.io.env, layout));
  const named = (name: string) => {
    try {
      return appNamed(apps, name);
    } catch {
      return undefined;
    }
  };
  const storeWork = readStoreWork(context.io.env, layout);
  const reports = apps.map((app) => readApp(context.git, app, storeWork));
  const listed = new Set(
    reports.flatMap(({ items }) => items.map(({ app, id }) => `${app}\n${id}`)),
  );
  // A record whose work file left the default branch, or whose app cannot be read. A retired app
  // that is not configured again lists none.
  const recordOnly = [...storeWork.records.values()].flatMap((record) => {
    const configured = named(record.repository);
    const app = configured?.id ?? record.repository;
    return listed.has(`${app}\n${record.id}`) ||
      listed.has(`${record.repository}\n${record.id}`) ||
      (configured === undefined && storeWork.retired.has(record.repository))
      ? []
      : [
          inventoryItem(app, record.id, record, {
            approved: null,
            owner: null,
            status: null,
            superseded: false,
            title: null,
          }),
        ];
  });
  const order = new Map(apps.map((app, index) => [app.id, index]));
  const items = [...reports.flatMap(({ items }) => items), ...recordOnly].sort(
    (left, right) =>
      (order.get(left.app) ?? apps.length) - (order.get(right.app) ?? apps.length) ||
      left.app.localeCompare(right.app) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  return {
    apps: reports.map(({ status }) => status),
    items,
    root: layout.root,
    store: storeWork.state,
    ...(storeWork.failure === undefined ? {} : { [statusStoreFailure]: storeWork.failure }),
  };
}

/**
 * The selected apps and, for `APP/ROLE` of a multi-role app, the role whose items are kept. `APP`
 * and a single-role app select the whole app.
 */
function selectScope<T extends ScopeApp>(
  layout: Layout,
  apps: readonly T[],
  address: string | null,
): { apps: ReadonlySet<T>; role: string | null } {
  if (address === null) {
    return { apps: new Set(apps), role: null };
  }
  let keys: string[];
  try {
    keys = resolveTargets(layout.config.apps, address);
  } catch (error) {
    if (isMalformedAddress(error)) {
      throw new StatusUsageError(error.message);
    }
    throw error;
  }
  const app = apps.find(({ id }) => id === splitRoleKey(keys[0]!).app)!;
  const whole = app.roles.every((role) => keys.includes(role));
  return { apps: new Set([app]), role: whole ? null : keys[0]! };
}

type ScopeApp = Pick<App, "id" | "roles" | "renames">;

/** Which apps, roles and store records the address selects. */
interface Scope<T extends ScopeApp> {
  /** Whether no address narrows the report. */
  readonly all: boolean;
  readonly selected: { readonly apps: ReadonlySet<T>; readonly role: string | null };
  /** The app owning a role, else the root app for a role that belongs to no app. */
  readonly appOfRole: (role: string) => T | undefined;
  readonly appInScope: (role: string) => T | undefined;
  readonly inScope: (role: string) => boolean;
  /** The app with this ID or former ID. */
  readonly named: (name: string) => T | undefined;
  readonly nameInScope: (name: string) => boolean;
}

function scopeOf<T extends ScopeApp>(
  layout: Layout,
  apps: readonly T[],
  address: string | null,
): Scope<T> {
  const selected = selectScope(layout, apps, address);
  // Requests and records whose owner belongs to no app read as the root app's, if there is one.
  const rootId = rootApp(layout);
  const appAtRoot = apps.find((app) => app.id === rootId);
  const appOfRole = (role: string) => appOfRoleKey(apps, role) ?? appAtRoot;
  const appInScope = (role: string) => {
    const app = appOfRole(role);
    return app !== undefined && selected.apps.has(app) ? app : undefined;
  };
  const inScope = (role: string) =>
    address === null ||
    (selected.role === null ? appInScope(role) !== undefined : selected.role === role);
  const named = (name: string) => {
    try {
      return appNamed(apps, name);
    } catch {
      return undefined;
    }
  };
  const nameInScope = (name: string) => {
    const app = named(name);
    return app !== undefined && selected.apps.has(app);
  };
  return { all: address === null, appInScope, appOfRole, inScope, nameInScope, named, selected };
}

/** The pending questions, unread originals and active holds the scope selects. */
function storeViews(
  scope: Scope<ScopeApp>,
  storeWork: StoreWorkSnapshot,
  configured: ReadonlySet<string>,
): Pick<StatusReport, "activeHolds" | "pendingQuestions" | "staleServers" | "unread"> {
  const { all, inScope, nameInScope } = scope;
  const activeHolds = storeWork.holds.filter((hold) => {
    if (all) {
      return true;
    }
    const [kind, id] = hold.scope.split(":");
    if ((kind === "app" || kind === "game") && id !== undefined) {
      return nameInScope(id);
    }
    return (
      (hold.crew !== null && inScope(hold.crew)) ||
      (kind === "crew" && id !== undefined && inScope(id))
    );
  });
  return {
    activeHolds,
    pendingQuestions: storeWork.questions.filter(
      ({ crew, state }) => state === "pending" && inScope(crew),
    ),
    // A crew no longer configured has no wake server to restart.
    staleServers: storeWork.staleServers.filter(
      ({ crew }) => configured.has(crew) && inScope(crew),
    ),
    unread: storeWork.unread.filter(({ to }) => inScope(to)),
  };
}

/**
 * The pending questions, unread originals, active holds and stale channel servers the address
 * selects, and whether wakes are paused, read from the store and the configuration alone: no Git
 * command runs.
 */
export function collectStatus(
  context: Pick<StatusContext, "io">,
  root: string,
  address: string | null,
): StatusReport {
  const layout = loadLayout(root);
  const apps = Object.entries(layout.config.apps)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, entry]) => ({ id, roles: entry.roles }));
  const storeWork = readStoreWork(context.io.env, layout);
  return {
    ...storeViews(
      scopeOf(layout, apps, address),
      storeWork,
      new Set(apps.flatMap(({ roles }) => roles)),
    ),
    complete: storeWork.state.status !== "unavailable",
    filters: { address },
    root: layout.root,
    schema: STATUS_SCHEMA,
    store: storeWork.state,
    wakes: { paused: workspaceWakePaused(layout) },
  };
}

/** True when the store or any selected app could not be read. */
export function incomplete(report: {
  readonly store: WorkInventory["store"];
  readonly apps?: readonly AppStatus[];
}): boolean {
  return (
    report.store.status === "unavailable" ||
    (report.apps?.some((app) => app.status === "unavailable") ?? false)
  );
}
