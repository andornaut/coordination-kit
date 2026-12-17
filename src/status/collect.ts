// `coordination-kit status`: every configured app's work items joined with their store records,
// imported requests and delivery evidence, one derived status per item. Read-only: one history
// pass per checkout, one work-file pass per app and one read of the store.
import { realpathSync } from "node:fs";
import { basename } from "node:path";

import { isMalformedAddress, resolveAddress, splitRoleKey } from "../core/address.ts";
import type { Io } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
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
import {
  distinctWorkRefs,
  projectRepositoryWork,
  type WorkRecord,
} from "../store/work-records/work.ts";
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

export class StatusUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusUsageError";
  }
}

interface StatusOptions {
  /** `APP` or `APP/*` for the whole app, `APP/ROLE` for one role; null for every app. */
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

interface UnmatchedRequest extends RequestEntry {
  readonly app: string | null;
  readonly summary: string;
  readonly work: readonly string[];
  readonly closedAt: string | null;
}

type WorkTime = { readonly app: string; readonly id: string; readonly at: string };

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
    readonly deployment: "store" | "git" | null;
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

export interface StatusReport {
  readonly schema: typeof STATUS_SCHEMA;
  readonly root: string;
  readonly store: StoreWorkSnapshot["state"];
  readonly filters: StatusOptions;
  readonly apps: readonly AppStatus[];
  readonly items: readonly StatusItem[];
  readonly pendingQuestions: readonly QuestionView[];
  readonly unread: readonly UnreadMessage[];
  readonly activeHolds: readonly HoldView[];
  readonly unmatchedRequests: readonly UnmatchedRequest[];
  readonly recentActivity: readonly WorkTime[];
  readonly recentCompletions: readonly WorkTime[];
}

interface StatusContext {
  readonly io: Pick<Io, "env">;
  readonly git: GitRunner;
}

/** Records kept under an app's earlier name read as the app's own. */
function currentNames(source: StoreWorkSnapshot, apps: readonly App[]): StoreWorkSnapshot {
  let view = source;
  for (const app of apps) {
    if (app.previousName !== undefined) {
      view = renamedView(view, app.id, app.previousName);
    }
  }
  return view;
}

function renamedView(
  source: StoreWorkSnapshot,
  current: string,
  previous: string,
): StoreWorkSnapshot {
  const records = new Map(source.records);
  const sameApp = (name: string) => name === current || name === previous;
  const entries = [...records.values()];
  const incoming = Map.groupBy(
    entries.filter((row) => row.parent !== null && sameApp(row.parent.repository)),
    (row) => row.parent!.id,
  );
  const affected = new Set(
    entries.flatMap((row) => [
      ...(row.repository === previous ? [row.id] : []),
      ...(row.parent !== null && sameApp(row.parent.repository) ? [row.parent.id] : []),
    ]),
  );
  const unattachedChildren = new Map(source.unattachedChildren ?? []);
  for (const id of affected) {
    const currentKey = `${current}\n${id}`;
    const previousKey = `${previous}\n${id}`;
    const parents = [records.get(currentKey), records.get(previousKey)].filter(
      (row) => row !== undefined,
    );
    const children = (incoming.get(id) ?? []).map(({ id, repository }) => ({ id, repository }));
    const projected = projectRepositoryWork({ id, repository: current }, parents, children);
    if (projected !== null) {
      records.delete(previousKey);
      records.set(currentKey, projected);
    } else if (children.length > 0) {
      unattachedChildren.set(currentKey, distinctWorkRefs(children));
    }
  }
  return { ...source, records, unattachedChildren };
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
    const derived = deriveWorkFile({
      deployed: shipment.deployed,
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
    const block =
      CLOSED.has(derived.status) && !record?.repositoryContinuity?.conflict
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
      deliverySource: shipment.source,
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
      history = readHistory(git, app.checkout);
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
    mainFiles = readMainFiles(git, app.checkout, workDirectory(app));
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
  const snapshot = currentNames(snapshotStoreWork(store), [app]);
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
 * The selected apps and, for a single role of a multi-role app, the role whose items are kept.
 * `APP` names the app's default role; `APP/*` and a single-role app select the whole app.
 */
function selectScope(
  layout: Layout,
  apps: readonly App[],
  address: string | null,
): { apps: ReadonlySet<App>; role: string | null } {
  if (address === null) {
    return { apps: new Set(apps), role: null };
  }
  // A bare app ID selects the whole app, whatever its default role.
  const named = apps.find(({ id }) => id === address);
  if (named !== undefined) {
    return { apps: new Set([named]), role: null };
  }
  let keys: string[];
  try {
    keys = resolveAddress(layout.config.apps, address, { all: true });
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

/** Collect, derive and filter the status of every selected app's items. */
export function collectStatus(
  context: StatusContext,
  root: string,
  options: StatusOptions,
): StatusReport {
  const layout = loadLayout(root);
  const apps = listApps(context.git, layout);
  const selected = selectScope(layout, apps, options.address);
  const storeWork = currentNames(readStoreWork(context.io.env, layout), apps);
  const rootPath = (() => {
    try {
      return realpathSync(layout.root);
    } catch {
      return layout.root;
    }
  })();
  // Requests and records whose owner belongs to no app read as the root app's, if there is one.
  const rootApp = apps.find((app) => app.path === rootPath);
  const appOfRole = (role: string) => appOfRoleKey(apps, role) ?? rootApp;
  const histories: Histories = new Map();
  const reports = apps
    .filter((app) => selected.apps.has(app))
    .map((app) => readApp(context.git, app, histories, storeWork, selected.role));
  const linked = new Set(reports.flatMap((report) => [...report.linked]));
  const appInScope = (role: string) => {
    const app = appOfRole(role);
    return app !== undefined && selected.apps.has(app) ? app : undefined;
  };
  const inScope = (role: string) =>
    options.address === null ||
    (selected.role === null ? appInScope(role) !== undefined : selected.role === role);
  const since = options.since === null ? null : Date.parse(options.since);
  const recent = (at: string | null): at is string =>
    at !== null && (since === null || Date.parse(at) >= since);
  const unmatched = [...storeWork.requests.values()]
    .filter(
      (request) =>
        !linked.has(request.id) &&
        inScope(request.owner) &&
        (request.closed === null || recent(request.closed.at)) &&
        (!options.audit || userSource(request)),
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  const unmatchedRequests = unmatched.map((request): UnmatchedRequest => ({
    ...requestEntry(request),
    app: appOfRole(request.owner)?.id ?? null,
    closedAt: request.closed?.at ?? null,
    summary: request.summary,
    work: requestWork(request),
  }));
  const questions = storeWork.questions.filter((question) => inScope(question.role));
  const pendingQuestions = questions.filter(({ state }) => state === "pending");
  const unread = storeWork.unread.filter(({ to }) => inScope(to));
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
  const activeHolds = storeWork.holds.filter((hold) => {
    if (options.address === null) {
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
    return hold.role !== null && inScope(hold.role);
  });
  const workItems = reports.flatMap((report) => report.items);
  const attached = new Set(workItems.map((item) => item.store));
  const recordsWithoutFiles = [...storeWork.records.values()].flatMap((record) => {
    const app = named(record.repository);
    return !attached.has(record) &&
      (options.address === null || (app !== undefined && selected.apps.has(app))) &&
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
  let items = [...workItems, ...recordsWithoutFiles, ...requestedItems(unmatched, appInScope)].map(
    (item) => {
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
    },
  );
  if (options.states.length > 0) {
    items = items.filter(
      (item) =>
        options.states.includes(item.status) ||
        (options.states.includes("unverified") && item.deliveryVerified === false),
    );
  }
  if (options.audit) {
    items = items.filter((item) => item.userOriginated);
  }
  const order = new Map(apps.map((app, index) => [app.id, index]));
  items.sort(
    (left, right) =>
      (order.get(left.app) ?? apps.length) - (order.get(right.app) ?? apps.length) ||
      left.app.localeCompare(right.app) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  const timed = (field: "latestEvidenceAt" | "completedAt") =>
    items
      .flatMap((item) => {
        const at = item[field];
        return recent(at) ? [{ app: item.app, at, id: item.id }] : [];
      })
      .sort((left, right) => right.at.localeCompare(left.at));
  return {
    activeHolds,
    apps: reports.map((report) => report.status),
    filters: options,
    items: items.filter((item) => !CLOSED.has(item.status) || recent(item.latestEvidenceAt)),
    pendingQuestions,
    recentActivity: timed("latestEvidenceAt"),
    recentCompletions: timed("completedAt"),
    root: layout.root,
    schema: STATUS_SCHEMA,
    store: storeWork.state,
    unmatchedRequests,
    unread,
  };
}

/** True when the store or any selected app could not be read; the command then exits 1. */
export function incomplete(report: StatusReport): boolean {
  return (
    report.store.status === "unavailable" || report.apps.some((app) => app.status === "unavailable")
  );
}
