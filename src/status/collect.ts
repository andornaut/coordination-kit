// Every configured app's work items joined with their store records, imported requests and
// delivery evidence, one derived status per item: the inventory `status` and `work list` read.
// Read-only: one history pass per checkout, one work-file pass per app and one read of the store.
import { basename } from "node:path";

import { isMalformedAddress, resolveTargets, splitRoleKey } from "../core/address.ts";
import type { Io } from "../core/cli/io.ts";
import { type Layout, loadLayout, rootApp } from "../core/configuration/layout.ts";
import {
  type GitRunner,
  type History,
  type MainFiles,
  readHistory,
  readMainFiles,
} from "../core/git.ts";
import type { Store } from "../store/db.ts";
import type { HoldView, QuestionView } from "../store/decisions/questions.ts";
import type { UnreadMessage } from "../store/types.ts";
import type { RequestRecord } from "../store/work-records/requests.ts";
import type { WorkEvidence, WorkRecord, WorkState } from "../store/work-records/work.ts";
import { type App, appNamed, appOfRoleKey, listApps, workDirectory } from "../work/apps.ts";
import {
  CONVENTION_FILE,
  fieldIds,
  parseFrontMatter,
  type ShipmentPath,
  shipmentPath,
} from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { findLandings, type Landing, reachable } from "./delivery.ts";
import {
  ACTIVE_LEDGER_STATES,
  CLOSED,
  type DerivedStatus,
  deriveWorkFile,
  type StateFilter,
} from "./derive.ts";
import { createShipmentMatcher, type GitDeployment } from "./shipment.ts";
import { readStoreWork, snapshotStoreWork, type StoreWorkSnapshot } from "./sources.ts";

const STATUS_SCHEMA = 3;
/** The work owner is distinct from the owner of the current blocker. */
export const statusWorkOwner = Symbol("statusWorkOwner");
/** The error that made the store unavailable, kept out of the JSON report. */
export const statusStoreFailure = Symbol("statusStoreFailure");

export class StatusUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusUsageError";
  }
}

interface StatusOptions {
  /** `APP` for the whole app, `APP/ROLE` for one role; null for every app. */
  readonly address: string | null;
  readonly since: string | null;
  /** Derived statuses, or `unverified` for done items without their declared shipment. */
  readonly states: readonly StateFilter[];
  readonly audit: boolean;
}

interface AppStatus {
  readonly app: string;
  readonly name: string;
  readonly path: string;
  readonly checkout: string | null;
  readonly roles: readonly string[];
  readonly status: "available" | "unavailable";
  readonly reason: string | null;
  readonly main: string | null;
  readonly originMain: string | null;
}

interface RequestEntry {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly owner: string;
  readonly question: string | null;
  readonly requiredOwner: string | null;
  readonly reason: string | null;
  readonly updatedAt: string;
  readonly userSource: boolean;
}

export interface UnmatchedRequest extends RequestEntry {
  readonly app: string | null;
  readonly summary: string;
  readonly work: readonly string[];
  readonly closedAt: string | null;
}

export interface StatusItem {
  readonly [statusWorkOwner]?: string | null;
  readonly app: string;
  readonly id: string;
  readonly title: string | null;
  readonly status: DerivedStatus;
  readonly replacement: string | null;
  readonly blocked: boolean;
  readonly blocker: string | null;
  readonly owner: string | null;
  readonly waitingOnUser: boolean;
  readonly userOriginated: boolean;
  readonly deliveryVerified: boolean | null;
  readonly deliveryEvidence: ReturnType<typeof deriveWorkFile>["deliveryEvidence"];
  readonly latestEvidenceAt: string | null;
  readonly completedAt: string | null;
  readonly workFile: {
    readonly path: string;
    readonly status: string | null;
    readonly approved: string | null;
    readonly design: string | null;
    readonly shipment: ShipmentPath | null;
    /** The IDs the work file's `supersedes` names: one ID or a list. */
    readonly supersedes: readonly string[];
    readonly addedIn: string | null;
    readonly commit: string;
    readonly committedAt: string;
  } | null;
  /** Imported requests that name this item, or the request itself for a request item. */
  readonly requests: readonly RequestEntry[];
  /** The item's store work record; null when the store is absent or holds none. */
  readonly store: WorkRecord | null;
  readonly children?: WorkRecord["children"];
  /** Which evidence set `landed` and `deployed`: store stage evidence is preferred to Git. */
  readonly deliverySource: {
    readonly landing: "store" | "git" | null;
    /** `history` for a deployment that predates Coordination Kit 20 on the store. */
    readonly deployment: "store" | "git" | "history" | null;
  };
  readonly delivery: {
    readonly landing: Landing | null;
    readonly onOrigin: boolean | null;
    /** The first release tag containing a `shipment: release` item's landing. */
    readonly deployed: GitDeployment | null;
    /** A release tag containing only a title or ID citation, which does not verify the work. */
    readonly heuristicDeployment: GitDeployment | null;
  };
}

/** Every selected item, open and closed, with its full store record, and the store views. */
export interface WorkInventory {
  readonly root: string;
  readonly store: StoreWorkSnapshot["state"];
  readonly apps: readonly AppStatus[];
  readonly items: readonly StatusItem[];
  readonly pendingQuestions: readonly QuestionView[];
  readonly unread: readonly UnreadMessage[];
  readonly staleChannels: StoreWorkSnapshot["staleChannels"];
  readonly activeHolds: readonly HoldView[];
  /** Imported requests no work file names, open and closed. */
  readonly unmatchedRequests: readonly UnmatchedRequest[];
  readonly [statusStoreFailure]?: unknown;
}

/** A `status` item's store record: its state and latest stage evidence. */
interface StoreSummary {
  readonly state: WorkState;
  readonly latestEvidence: Pick<WorkEvidence, "at" | "ref" | "sha" | "stage"> | null;
}

/** A `status` item: `work show` prints the full store record. */
export type StatusReportItem = Omit<StatusItem, "store"> & {
  readonly store: StoreSummary | null;
};

export interface StatusReport extends Omit<WorkInventory, "items"> {
  readonly schema: typeof STATUS_SCHEMA;
  readonly filters: StatusOptions;
  readonly items: readonly StatusReportItem[];
}

interface StatusContext {
  readonly io: Pick<Io, "env">;
  readonly git: GitRunner;
}

function userSource(request: RequestRecord): boolean {
  return request.source.origin === "native-user" || /^user\b/i.test(request.source.reference ?? "");
}

function requestEntry(request: RequestRecord): RequestEntry {
  return {
    id: request.id,
    kind: request.kind,
    owner: request.owner,
    question: request.question,
    reason: request.reason,
    requiredOwner: request.requiredOwner,
    state: request.closed === null ? request.state : "closed",
    updatedAt: request.updatedAt,
    userSource: userSource(request),
  };
}

/** The work IDs a request names: its own list and, once closed, the work its owner named. */
function requestWork(request: RequestRecord): string[] {
  return [...request.work, ...(request.closed?.work == null ? [] : [request.closed.work])];
}

function latest(times: readonly (string | null | undefined)[]): string | null {
  let best: number | null = null;
  for (const time of times) {
    const value = time === null || time === undefined ? Number.NaN : Date.parse(time);
    if (!Number.isNaN(value) && (best === null || value > best)) {
      best = value;
    }
  }
  return best === null ? null : new Date(best).toISOString();
}

/** Blocker and owner from a blocked or waiting linked request. */
function blockage(requests: readonly RequestEntry[]): {
  blocker: string | null;
  owner: string | null;
  blocked: boolean;
} {
  const request = requests.find((entry) => entry.state === "blocked" || entry.state === "waiting");
  if (request !== undefined) {
    return { blocked: true, blocker: request.reason, owner: request.requiredOwner };
  }
  return { blocked: false, blocker: null, owner: null };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

interface AppItems {
  readonly status: AppStatus;
  readonly items: StatusItem[];
  readonly linked: Set<string>;
}

/** Each work file's front matter, in path order, skipping the convention file and subdirectories. */
function workFileEntries(directory: string, files: MainFiles["files"]) {
  return [...files.values()]
    .filter((file) => {
      const name = file.path.slice(directory.length + 1);
      return !name.includes("/") && name.endsWith(".md") && name !== CONVENTION_FILE;
    })
    .sort((left, right) => (left.path < right.path ? -1 : 1))
    .map((file) => {
      const fields = parseFrontMatter(file.text)?.fields ?? {};
      return {
        approved: text(fields.approved),
        design: text(fields.design),
        fields,
        file,
        id: text(fields.id) ?? basename(file.path, ".md"),
        shipment: shipmentPath(fields.shipment),
        status: text(fields.status),
        supersedes: fieldIds(fields.supersedes),
        title: text(fields.title),
      };
    });
}

/** One status item per work file and the imported requests they name. */
function appItems(
  git: GitRunner,
  app: App,
  history: History,
  mainFiles: MainFiles,
  storeWork: StoreWorkSnapshot,
  role: string | null,
): Pick<AppItems, "items" | "linked"> {
  const { doneAt, files, statusAt } = mainFiles;
  const linked = new Set<string>();
  const onMain = reachable(history, history.main);
  const workFiles = workFileEntries(workDirectory(app), files);
  const matchShipment = createShipmentMatcher(git, {
    history,
    needsReleaseMarks: workFiles.some(({ shipment }) => shipment === "release"),
    path: app.checkout!,
  });
  const { addedIn, landing } = findLandings(
    history,
    onMain,
    workFiles.map((work) => ({
      id: work.id,
      legacyDoneFlip: work.shipment === null,
      path: work.file.path,
      title: work.title,
    })),
    doneAt,
    app.within,
  );
  const supersededBy = new Map<string, string>();
  const workById = new Map(workFiles.map((work) => [work.id, work]));
  for (const work of workFiles) {
    if (!["proposed", "declined", "cancelled"].includes(work.status ?? "proposed")) {
      for (const id of work.supersedes) {
        supersededBy.set(id, work.id);
      }
    }
  }
  const requestsByWork = new Map<string, RequestRecord[]>();
  const sortedRequests = [...storeWork.requests.values()].sort((left, right) =>
    left.id < right.id ? -1 : 1,
  );
  for (const request of sortedRequests) {
    for (const id of new Set([request.id, ...requestWork(request)])) {
      if (workById.has(id)) {
        const entries = requestsByWork.get(id) ?? [];
        entries.push(request);
        requestsByWork.set(id, entries);
        // A role filter must not turn a linked request into a standalone item.
        linked.add(request.id);
      }
    }
  }
  const items: StatusItem[] = [];
  for (const work of workFiles) {
    const linkedRequests = requestsByWork.get(work.id) ?? [];
    const requests = linkedRequests.map(requestEntry);
    const key = `${app.id}\n${work.id}`;
    const record = storeWork.records.get(key) ?? null;
    const children = storeWork.unattachedChildren?.get(key);
    const fileOwner = workOwner(app, work.fields);
    if (
      role !== null &&
      record?.owner !== role &&
      fileOwner !== role &&
      !requests.some((request) => request.owner === role)
    ) {
      continue;
    }
    const shipment = matchShipment({
      evidence: record?.evidence ?? [],
      inferredLanding: landing.get(work.id) ?? null,
      work,
    });
    const replacement = supersededBy.get(work.id) ?? null;
    // A declared deployment or release that landed or closed before Coordination Kit 20 first
    // wrote the store counts as delivered: its deployment was recorded outside the store.
    const history =
      !shipment.deployed &&
      (work.shipment === "deployment" || work.shipment === "release") &&
      [
        shipment.landedAt,
        work.status === "done" ? doneAt.get(work.file.path)?.at : null,
        record?.finishedStatus === "done" ? record.finishedAt : null,
      ].some((at) => at != null && storeWork.predatesUpgrade(at));
    const derived = deriveWorkFile({
      deployed: shipment.deployed || history,
      frontMatter:
        work.status === "approved" && record?.finishedStatus === "done" ? "done" : work.status,
      landed: shipment.landed,
      publishedSource: shipment.publishedSource,
      shipment: work.shipment,
      started:
        record?.startedAt != null ||
        requests.some((request) => ACTIVE_LEDGER_STATES.has(request.state as never)),
      supersededBy: replacement,
    });
    const block = CLOSED.has(derived.status)
      ? { blocked: false, blocker: null, owner: null }
      : record?.block != null
        ? { blocked: true, blocker: record.block.reason, owner: record.block.owner }
        : blockage(requests);
    const replacementWork = replacement === null ? undefined : workById.get(replacement);
    const completedAt = !CLOSED.has(derived.status)
      ? null
      : latest([
          replacementWork === undefined
            ? statusAt.get(work.file.path)?.at
            : statusAt.get(replacementWork.file.path)?.at,
          record?.finishedAt,
        ]);
    items.push({
      ...block,
      app: app.id,
      completedAt,
      delivery: shipment.delivery,
      deliveryEvidence: derived.deliveryEvidence,
      deliverySource: history ? { ...shipment.source, deployment: "history" } : shipment.source,
      deliveryVerified: derived.deliveryVerified,
      id: work.id,
      // Edits to a closed item's work file do not count as new activity.
      latestEvidenceAt: latest([
        CLOSED.has(derived.status) ? completedAt : work.file.at,
        shipment.landedAt,
        shipment.deployedAt,
        record?.updatedAt,
        ...linkedRequests.map((request) => request.closed?.at ?? request.updatedAt),
      ]),
      replacement: derived.replacement,
      requests,
      status: derived.status,
      [statusWorkOwner]: record?.owner ?? fileOwner,
      ...(children === undefined ? {} : { children }),
      store: record,
      title: work.title,
      userOriginated:
        /^user\b/i.test(work.approved ?? "") || requests.some((request) => request.userSource),
      waitingOnUser:
        derived.status === "proposed" || requests.some((request) => request.question === "pending"),
      workFile: {
        addedIn: addedIn.get(work.id) ?? null,
        approved: work.approved,
        commit: work.file.commit,
        committedAt: work.file.at,
        design: work.design,
        path: work.file.path,
        shipment: work.shipment,
        status: work.status,
        supersedes: work.supersedes,
      },
    });
  }
  return { items, linked };
}

/** One history read per checkout, shared by the apps it holds. */
type Histories = Map<string, History | Error>;

function readApp(
  git: GitRunner,
  app: App,
  histories: Histories,
  storeWork: StoreWorkSnapshot,
  role: string | null,
): AppItems {
  const base: AppStatus = {
    app: app.id,
    checkout: app.checkout,
    main: null,
    name: app.name,
    originMain: null,
    path: app.path,
    reason: app.reason,
    roles: app.roles,
    status: "unavailable",
  };
  if (app.reason !== null || app.checkout === null) {
    return { items: [], linked: new Set(), status: base };
  }
  let history = histories.get(app.checkout);
  if (history === undefined) {
    try {
      history = readHistory(git, app, app.checkout);
    } catch (error) {
      history = error instanceof Error ? error : new Error(String(error));
    }
    histories.set(app.checkout, history);
  }
  let mainFiles: MainFiles;
  try {
    if (history instanceof Error) {
      throw history;
    }
    mainFiles = readMainFiles(git, app.branch, app.checkout, workDirectory(app));
  } catch (error) {
    return {
      items: [],
      linked: new Set(),
      status: { ...base, reason: error instanceof Error ? error.message : String(error) },
    };
  }
  const { items, linked } = appItems(git, app, history, mainFiles, storeWork, role);
  return {
    items,
    linked,
    status: {
      ...base,
      main: history.main,
      originMain: history.originMain,
      reason: null,
      status: "available",
    },
  };
}

/** Use the status matcher against the store snapshot held by a work command. */
export function workShipmentVerified(git: GitRunner, app: App, store: Store, id: string): boolean {
  const snapshot = snapshotStoreWork(store);
  const { items } = readApp(git, app, new Map(), snapshot, null);
  return items.some((item) => item.id === id && item.deliveryVerified === true);
}

/** Open imported requests that no work file names: `requested` items of their owner's app. */
function requestedItems(
  requests: readonly RequestRecord[],
  appOf: (role: string) => App | undefined,
): StatusItem[] {
  const items: StatusItem[] = [];
  for (const request of requests) {
    if (request.closed !== null) {
      continue;
    }
    const app = appOf(request.owner);
    if (app === undefined) {
      continue;
    }
    const entry = requestEntry(request);
    items.push({
      ...blockage([entry]),
      app: app.id,
      completedAt: null,
      delivery: { deployed: null, heuristicDeployment: null, landing: null, onOrigin: null },
      deliveryEvidence: null,
      deliverySource: { deployment: null, landing: null },
      deliveryVerified: null,
      id: request.id,
      latestEvidenceAt: latest([request.updatedAt]),
      replacement: null,
      requests: [entry],
      status: "requested",
      [statusWorkOwner]: request.owner,
      store: null,
      title: request.summary,
      userOriginated: entry.userSource,
      waitingOnUser: entry.question === "pending",
      workFile: null,
    });
  }
  return items;
}

/** Preserve work records when an app or its current work file cannot be read. */
function recordOnlyItem(record: WorkRecord, app: string): StatusItem {
  const block = record.state === "finished" ? null : record.block;
  const merged = record.evidence.some(({ stage }) => stage === "merged");
  const deployed = record.evidence.some(({ stage }) => stage === "deployed");
  return {
    app,
    blocked: block !== null,
    blocker: block?.reason ?? null,
    completedAt: record.finishedAt,
    delivery: { deployed: null, heuristicDeployment: null, landing: null, onOrigin: null },
    deliveryEvidence: deployed ? "deployed" : null,
    deliverySource: { deployment: deployed ? "store" : null, landing: merged ? "store" : null },
    deliveryVerified: deployed ? true : null,
    id: record.id,
    latestEvidenceAt: latest([record.updatedAt]),
    owner: block?.owner ?? null,
    replacement: record.successors[0] ?? null,
    requests: [],
    status:
      record.state === "finished"
        ? (record.finishedStatus ?? "done")
        : deployed
          ? "deployed"
          : merged
            ? "landed"
            : record.startedAt === null
              ? "requested"
              : "in-progress",
    [statusWorkOwner]: record.owner,
    store: record,
    title: null,
    userOriginated: false,
    waitingOnUser: false,
    workFile: null,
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

type ScopeApp = Pick<App, "id" | "roles" | "renamed">;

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
): Pick<StatusReport, "activeHolds" | "pendingQuestions" | "staleChannels" | "unread"> {
  const { all, inScope, nameInScope } = scope;
  const activeHolds = storeWork.holds.filter((hold) => {
    if (all) {
      return true;
    }
    if (hold.source === "user-policy" && hold.scope.startsWith("work:")) {
      const [, app] = hold.scope.split(":");
      return app !== undefined && nameInScope(app);
    }
    const [kind, id] = hold.scope.split(":");
    if ((kind === "app" || kind === "game") && id !== undefined) {
      return nameInScope(id);
    }
    if (hold.source === "approval-ledger") {
      return (
        (hold.role !== null && inScope(hold.role)) ||
        hold.scope
          .slice(5)
          .split(",")
          .some((ref) => nameInScope(ref.split(":")[0]!))
      );
    }
    return (
      (hold.role !== null && inScope(hold.role)) ||
      (kind === "role" && id !== undefined && inScope(id))
    );
  });
  return {
    activeHolds,
    pendingQuestions: storeWork.questions.filter(
      ({ role, state }) => state === "pending" && inScope(role),
    ),
    staleChannels: storeWork.staleChannels.filter(({ role }) => inScope(role)),
    unread: storeWork.unread.filter(({ to }) => inScope(to)),
  };
}

/** Collect and derive every selected app's items, open and closed, with the store views. */
export function collectInventory(
  context: StatusContext,
  root: string,
  address: string | null,
): WorkInventory {
  const layout = loadLayout(root);
  const apps = listApps(context.git, layout);
  const scope = scopeOf(layout, apps, address);
  const { appInScope, appOfRole, inScope, named, selected } = scope;
  const storeWork = readStoreWork(context.io.env, layout);
  const histories: Histories = new Map();
  const reports = apps
    .filter((app) => selected.apps.has(app))
    .map((app) => readApp(context.git, app, histories, storeWork, selected.role));
  const linked = new Set(reports.flatMap((report) => [...report.linked]));
  const unmatched = [...storeWork.requests.values()]
    .filter((request) => !linked.has(request.id) && inScope(request.owner))
    .sort((left, right) => left.id.localeCompare(right.id));
  const unmatchedRequests = unmatched.map((request): UnmatchedRequest => ({
    ...requestEntry(request),
    app: appOfRole(request.owner)?.id ?? null,
    closedAt: request.closed?.at ?? null,
    summary: request.summary,
    work: requestWork(request),
  }));
  const { activeHolds, pendingQuestions, staleChannels, unread } = storeViews(scope, storeWork);
  const workItems = reports.flatMap((report) => report.items);
  const attached = new Set(workItems.map((item) => item.store));
  const recordsWithoutFiles = [...storeWork.records.values()].flatMap((record) => {
    const app = named(record.repository);
    return !attached.has(record) &&
      (address === null || (app !== undefined && selected.apps.has(app))) &&
      (selected.role === null || record.owner === selected.role)
      ? [recordOnlyItem(record, app?.id ?? record.repository)]
      : [];
  });
  const questionsByItem = new Map<string, QuestionView[]>();
  for (const question of storeWork.questions) {
    const app = appOfRole(question.role);
    const refs =
      question.dependsOn ??
      question.codex?.dependsOn ??
      (inScope(question.role) && app !== undefined && question.work !== null
        ? [{ id: question.work, repository: app.id }]
        : []);
    for (const ref of refs) {
      const target = named(ref.repository);
      if (target === undefined) {
        continue;
      }
      const key = `${target.id}\n${ref.id}`;
      const belonging = questionsByItem.get(key) ?? [];
      belonging.push(question);
      questionsByItem.set(key, belonging);
    }
  }
  const items = [
    ...workItems,
    ...recordsWithoutFiles,
    ...requestedItems(unmatched, appInScope),
  ].map((item) => {
    const belonging = questionsByItem.get(`${item.app}\n${item.id}`);
    return belonging === undefined
      ? item
      : {
          ...item,
          latestEvidenceAt: latest([
            item.latestEvidenceAt,
            ...belonging.map(({ closedAt, openedAt }) => closedAt ?? openedAt),
          ]),
          waitingOnUser: item.waitingOnUser || belonging.some(({ state }) => state === "pending"),
        };
  });
  const order = new Map(apps.map((app, index) => [app.id, index]));
  items.sort(
    (left, right) =>
      (order.get(left.app) ?? apps.length) - (order.get(right.app) ?? apps.length) ||
      left.app.localeCompare(right.app) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  return {
    activeHolds,
    apps: reports.map((report) => report.status),
    items,
    pendingQuestions,
    root: layout.root,
    staleChannels,
    store: storeWork.state,
    unmatchedRequests,
    unread,
    ...(storeWork.failure === undefined ? {} : { [statusStoreFailure]: storeWork.failure }),
  };
}

function storeSummary(record: WorkRecord | null): StoreSummary | null {
  if (record === null) {
    return null;
  }
  const latest = record.evidence.at(-1);
  return {
    latestEvidence:
      latest === undefined
        ? null
        : { at: latest.at, ref: latest.ref, sha: latest.sha, stage: latest.stage },
    state: record.state,
  };
}

/**
 * The `status` report: open items, or with `--state` the items of those statuses, each with a
 * summary of its store record. `--since` limits the closed items `--state` selects, and `--audit`
 * keeps user-originated items and requests.
 */
export function collectStatus(
  context: StatusContext,
  root: string,
  options: StatusOptions,
): StatusReport {
  const { items, unmatchedRequests, ...inventory } = collectInventory(
    context,
    root,
    options.address,
  );
  const since = options.since === null ? null : Date.parse(options.since);
  const recent = (at: string | null) => at !== null && (since === null || Date.parse(at) >= since);
  const selected = items.filter((item) =>
    options.states.length === 0
      ? !CLOSED.has(item.status)
      : (options.states.includes(item.status) ||
          (options.states.includes("unverified") && item.deliveryVerified === false)) &&
        (!CLOSED.has(item.status) || recent(item.latestEvidenceAt)),
  );
  return {
    ...inventory,
    filters: options,
    items: selected
      .filter((item) => !options.audit || item.userOriginated)
      .map((item) => ({ ...item, store: storeSummary(item.store) })),
    schema: STATUS_SCHEMA,
    unmatchedRequests: unmatchedRequests.filter(
      (request) => request.closedAt === null && (!options.audit || request.userSource),
    ),
  };
}

/** The store-only report of `status --store-only`: no Git reads, so no apps or work items. */
export type StoreStatusReport = Pick<
  StatusReport,
  | "activeHolds"
  | "filters"
  | "pendingQuestions"
  | "root"
  | "schema"
  | "store"
  | "staleChannels"
  | "unread"
  | typeof statusStoreFailure
> & { readonly storeOnly: true };

/**
 * The pending questions, unread originals and active holds the address selects, read from the
 * store and the configuration alone: no Git command runs.
 */
export function collectStoreStatus(
  context: Pick<StatusContext, "io">,
  root: string,
  address: string | null,
): StoreStatusReport {
  const layout = loadLayout(root);
  const { renamed } = layout.config;
  const apps = Object.entries(layout.config.apps)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, entry]) => ({
      id,
      roles: entry.roles,
      ...(renamed === undefined ? {} : { renamed }),
    }));
  const storeWork = readStoreWork(context.io.env, layout);
  return {
    ...storeViews(scopeOf(layout, apps, address), storeWork),
    filters: { address, audit: false, since: null, states: [] },
    root: layout.root,
    schema: STATUS_SCHEMA,
    store: storeWork.state,
    storeOnly: true,
    ...(storeWork.failure === undefined ? {} : { [statusStoreFailure]: storeWork.failure }),
  };
}

/** True when the store or any selected app could not be read; the command then exits 1. */
export function incomplete(report: {
  readonly store: WorkInventory["store"];
  readonly apps?: readonly AppStatus[];
}): boolean {
  return (
    report.store.status === "unavailable" ||
    (report.apps?.some((app) => app.status === "unavailable") ?? false)
  );
}
