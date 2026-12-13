// `coordination-kit status`: every registered repository's work items joined with their store
// records, imported requests and delivery evidence, one derived status per item. Read-only:
// one history pass and one work-file pass per repository, and one read of the coordinator state.
import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import type { Io } from "../core/cli/io.ts";
import { verifiedCheckoutOrigin } from "../core/configuration/checkoutBinding.ts";
import { appLayout, type Layout, loadLayout } from "../core/configuration/layout.ts";
import {
  type GitRunner,
  type History,
  type MainFiles,
  readHistory,
  readMainFiles,
  repositoryRoot,
} from "../core/git.ts";
import { publicRoleName } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import type { StoreGeneration } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import type { HoldView } from "../store/decisions/policyHolds.ts";
import type { QuestionView } from "../store/decisions/questions.ts";
import { publicHold, publicQuestion } from "../store/decisions/questionService.ts";
import { ensure, type UnreadMessage } from "../store/types.ts";
import type { RequestRecord } from "../store/work-records/requests.ts";
import {
  displayWork,
  distinctWorkRefs,
  projectRepositoryWork,
  type WorkRecord,
} from "../store/work-records/work.ts";
import {
  CONVENTION_FILE,
  fieldIds,
  parseFrontMatter,
  type ShipmentPath,
  shipmentPath,
} from "../workfiles/files.ts";
import { type RepositoryKind, workOwner } from "../workfiles/owner.ts";
import {
  deploymentMarks,
  type DeployPoint,
  findLandings,
  type Landing,
  reachable,
  readBusDeployments,
  releasePoints,
  workListings,
} from "./delivery.ts";
import {
  ACTIVE_LEDGER_STATES,
  CLOSED,
  DEFAULT_VERIFY_SINCE,
  type DeploymentChannel,
  type DerivedStatus,
  deriveWorkFile,
  type StateFilter,
} from "./derive.ts";
import { readStoreWork, snapshotStoreWork, type StoreWorkSnapshot } from "./sources.ts";

const STATUS_SCHEMA = 2;
const WORK_DIRECTORY = "docs/work";
/** Keeps distinct repositories grouped in Markdown without changing the JSON report. */
export const statusRepositoryPath = Symbol("statusRepositoryPath");
/** The work owner is distinct from the owner of the current blocker. */
export const statusWorkOwner = Symbol("statusWorkOwner");

export class StatusUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusUsageError";
  }
}

interface StatusOptions {
  /** `all`, `workspace`, an explicit app, kit or role scope, or an unambiguous bare selector. */
  readonly scope: string;
  readonly since: string | null;
  /** Derived statuses, or `unverified` for done items without deployment evidence. */
  readonly states: readonly StateFilter[];
  readonly audit: boolean;
  /** Done items without evidence whose done commit is at or after this instant are unverified. */
  readonly verifySince: string;
}

interface RepositoryStatus {
  readonly name: string;
  readonly kind: RepositoryKind;
  readonly path: string;
  readonly roles: readonly string[];
  readonly status: "available" | "unavailable";
  readonly reason: string | null;
  readonly main: string | null;
  readonly originMain: string | null;
  readonly deployment: {
    readonly channel: DeploymentChannel;
    /** `absent` for a game whose bus has no events directory yet. */
    readonly status: "available" | "absent" | "unavailable" | "not-applicable";
    readonly unreadable: number;
  };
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
  readonly repository: string | null;
  readonly summary: string;
  readonly work: readonly string[];
  readonly closedAt: string | null;
}

type WorkTime = { readonly repository: string; readonly id: string; readonly at: string };

interface GitDeployment {
  readonly sha: string;
  readonly at: string | null;
  readonly via: DeployPoint["via"];
  readonly tag: string | null;
  readonly matched: "landing" | "work-list";
}

export interface StatusItem {
  readonly [statusRepositoryPath]?: string | null;
  readonly [statusWorkOwner]?: string | null;
  readonly repository: string;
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
    readonly deployed: GitDeployment | null;
    /** A deployment containing only a title/ID match, which is insufficient to verify the work. */
    readonly heuristicDeployment: GitDeployment | null;
  };
}

export interface StatusReport {
  readonly schema: typeof STATUS_SCHEMA;
  readonly coordinator: {
    readonly root: string;
    readonly store: StoreWorkSnapshot["state"];
  };
  readonly filters: StatusOptions;
  readonly repositories: readonly RepositoryStatus[];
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
  readonly generation?: StoreGeneration;
  readonly git: GitRunner;
}

export interface Repository {
  readonly name: string;
  readonly previousName?: string;
  readonly kind: RepositoryKind;
  readonly path: string;
  readonly roles: string[];
  readonly reason: string | null;
}

function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The configured app or kit repository for the exact role, or the workspace root. */
function configPath(layout: Layout, role: string): string {
  const app = Object.values(layout.config.apps).find((entry) => entry.roles.includes(role));
  if (app !== undefined) {
    return resolve(layout.root, app.path);
  }
  if (Object.hasOwn(layout.config.kits, role)) {
    return resolve(layout.root, layout.config.kits[role]!.path);
  }
  return layout.root;
}

/** The distinct repositories behind the registry's roles, resolved through git and deduplicated. */
export function repositories(
  context: Pick<StatusContext, "git">,
  layout: Layout,
  registry: Registry,
): Repository[] {
  const known = new Map<string, { name: string; kind: RepositoryKind; previousName?: string }>();
  const unregistered: Repository[] = [];
  const addConfigured = (
    kind: "game" | "kit",
    name: string,
    configured: string,
    roles: readonly string[],
  ) => {
    const location = resolve(layout.root, configured);
    const path = real(location) ?? location;
    if (roles.some((role) => Object.hasOwn(registry.roles, role))) {
      known.set(path, { kind, name });
    } else {
      unregistered.push({ kind, name, path, reason: "repository-role-unregistered", roles: [] });
    }
  };
  for (const [id, entry] of Object.entries(layout.config.apps)) {
    addConfigured("game", id, entry.path, entry.roles);
  }
  for (const [id, entry] of Object.entries(layout.config.kits)) {
    addConfigured("kit", id, entry.path, [id]);
  }
  const coordinator = real(layout.root);
  if (coordinator !== null) {
    const origin = existsSync(join(layout.varDir, "checkout-rebind.json"))
      ? verifiedCheckoutOrigin(layout)
      : undefined;
    const name = layout.mode === "legacy" ? "game-coordinator" : basename(coordinator);
    const previousName = origin === undefined ? undefined : basename(origin);
    known.set(coordinator, {
      kind: "coordinator",
      name,
      ...(previousName === undefined || previousName === name ? {} : { previousName }),
    });
  }
  const found = new Map<string, Repository>();
  for (const role of Object.keys(registry.roles).sort()) {
    const candidates = [
      resolve(layout.root, registry.roles[role]!.worktree),
      configPath(layout, role),
    ];
    let root: string | null = null;
    let failure = "repository-unavailable";
    for (const candidate of candidates) {
      try {
        root = real(repositoryRoot(context.git, candidate));
        if (root !== null) {
          break;
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }
    const key = root ?? real(candidates[1]!) ?? candidates[1]!;
    const existing = found.get(key);
    if (existing !== undefined) {
      existing.roles.push(role);
      continue;
    }
    const identity = known.get(key) ?? { kind: "other" as const, name: basename(key) };
    found.set(key, {
      ...identity,
      path: key,
      reason: root === null ? failure : null,
      roles: [role],
    });
  }
  const inventory = [...found.values(), ...unregistered];
  return inventory
    .map((repository) => {
      const { previousName, ...exact } = repository;
      if (
        previousName !== undefined &&
        inventory.some((other) => other.path !== repository.path && other.name === previousName)
      ) {
        return exact;
      }
      return repository;
    })
    .sort((left, right) =>
      left.name === right.name
        ? left.path.localeCompare(right.path)
        : left.name < right.name
          ? -1
          : 1,
    );
}

function workspaceWorkView(
  source: StoreWorkSnapshot,
  repos: readonly Repository[],
): StoreWorkSnapshot {
  const workspace = repos.find((repo) => repo.kind === "coordinator" && repo.previousName);
  const previous = workspace?.previousName;
  if (workspace === undefined || previous === undefined) {
    return source;
  }
  const current = workspace.name;
  const records = new Map(source.records);
  const sameRepository = (name: string) => name === current || name === previous;
  const entries = [...records.values()];
  const incoming = Map.groupBy(
    entries.filter((row) => row.parent !== null && sameRepository(row.parent.repository)),
    (row) => row.parent!.id,
  );
  const affected = new Set(
    entries.flatMap((row) => [
      ...(row.repository === previous ? [row.id] : []),
      ...(row.parent !== null && sameRepository(row.parent.repository) ? [row.parent.id] : []),
    ]),
  );
  const unattachedChildren = new Map<string, WorkRecord["children"]>();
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

function gitDeployment(point: DeployPoint, matched: GitDeployment["matched"]): GitDeployment {
  return { at: point.at, matched, sha: point.sha, tag: point.tag, via: point.via };
}

function coveringTime(deployed: GitDeployment | null, citation: Landing | null): string | null {
  return deployed?.via === "last-deploy" &&
    deployed.matched === "landing" &&
    deployed.sha !== citation?.sha
    ? null
    : (deployed?.at ?? null);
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

interface RepositoryItems {
  readonly status: RepositoryStatus;
  readonly items: StatusItem[];
  readonly linked: Set<string>;
}

/** What one repository's history, work files and deployment points show. */
interface RepositoryEvidence {
  readonly repository: Repository;
  readonly channel: DeploymentChannel;
  readonly history: History;
  readonly mainFiles: MainFiles;
  readonly points: readonly DeployPoint[];
}

/** Each work file's front matter, in path order, skipping the convention file and subdirectories. */
function workFileEntries(files: MainFiles["files"]) {
  return [...files.values()]
    .filter((file) => {
      const name = file.path.slice(WORK_DIRECTORY.length + 1);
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
function repositoryItems(
  git: GitRunner,
  evidence: RepositoryEvidence,
  storeWork: StoreWorkSnapshot,
  verifySince: string,
  role: string | null,
  matchesOwner: ((owner: string) => boolean) | null,
): Pick<RepositoryItems, "items" | "linked"> {
  const { channel, history, points, repository } = evidence;
  const { doneAt, files, statusAt } = evidence.mainFiles;
  const linked = new Set<string>();
  const onMain = reachable(history, history.main);
  const onOrigin = history.originMain === null ? null : reachable(history, history.originMain);
  const reachablePoints = points.filter(
    ({ sha }) => onMain.has(sha) || onOrigin?.has(sha) === true,
  );
  const marks = deploymentMarks(history, reachablePoints);
  const listed = workListings(reachablePoints);
  const workFiles = workFileEntries(files);
  const releaseMarks =
    channel === "release-tag"
      ? marks
      : workFiles.some(({ shipment }) => shipment === "release")
        ? deploymentMarks(history, releasePoints(history))
        : new Map<string, DeployPoint>();
  const revisions = new Map(history.commits.map((commit) => [commit.sha, commit]));
  const exactRevision = (sha: string) => {
    const full = revisions.get(sha);
    if (full !== undefined) {
      return full;
    }
    const matches = history.commits.filter((commit) => commit.sha.startsWith(sha));
    return matches.length === 1 ? matches[0] : undefined;
  };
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
  );
  const retainedAncestry = new Map<string, boolean>();
  const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  const retainedCommitCovers = (merge: string, deployment: string): boolean => {
    if (!fullSha.test(merge) || !fullSha.test(deployment)) {
      return false;
    }
    const key = `${merge}:${deployment}`;
    const cached = retainedAncestry.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let covered = false;
    try {
      git(repository.path, ["merge-base", "--is-ancestor", merge, deployment]);
      covered = true;
    } catch {
      // Divergent history or a missing commit object is not evidence.
    }
    retainedAncestry.set(key, covered);
    return covered;
  };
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
    if (matchesOwner !== null && !matchesOwner(request.owner)) {
      continue;
    }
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
    const key = `${repository.name}\n${work.id}`;
    const stored = storeWork.records.get(key);
    const children = storeWork.unattachedChildren?.get(key);
    const record =
      stored !== undefined &&
      (matchesOwner === null || (stored.owner !== null && matchesOwner(stored.owner)))
        ? stored
        : null;
    const fileOwner = workOwner(repository, work.fields);
    if (
      role !== null &&
      record?.owner !== role &&
      fileOwner !== role &&
      !requests.some((request) => request.owner === role)
    ) {
      continue;
    }
    const evidence = record?.evidence ?? [];
    const merged = evidence.findLast(({ stage }) => stage === "merged");
    const mergedCommit = merged === undefined ? undefined : exactRevision(merged.sha);
    const recordedLanding: Landing | null =
      mergedCommit === undefined
        ? null
        : { at: mergedCommit.at, rule: "recorded-merge", sha: mergedCommit.sha };
    const land = merged === undefined ? (landing.get(work.id) ?? null) : recordedLanding;
    const confirmedLanding = land?.rule === "recorded-merge" || land?.rule === "done-flip";
    const coversLanding = (sha: string): boolean => {
      if (merged === undefined) {
        return false;
      }
      const deliveryCommit = exactRevision(sha);
      if (deliveryCommit !== undefined && mergedCommit !== undefined) {
        return (
          deliveryCommit.sha === mergedCommit.sha ||
          reachable(history, deliveryCommit.sha).has(mergedCommit.sha)
        );
      }
      // Both SHAs come from this item's structured evidence. The original commits
      // can remain in Git after main's history changes.
      return retainedCommitCovers(mergedCommit?.sha ?? merged.sha, deliveryCommit?.sha ?? sha);
    };
    const explicit = work.shipment !== null;
    const noDeclaredLanding = !explicit && merged === undefined;
    const storeDeployed =
      work.shipment !== "source" &&
      evidence.some(({ sha, stage }) => {
        const expected =
          work.shipment === "release"
            ? stage === "published"
            : stage === "deployed" ||
              (!explicit && channel === "release-tag" && stage === "published");
        return expected && ((work.status === "done" && noDeclaredLanding) || coversLanding(sha));
      });
    const publishedSource =
      work.shipment === "source" &&
      mergedCommit !== undefined &&
      onOrigin?.has(mergedCommit.sha) === true &&
      evidence.some(
        ({ sha, stage }) => stage === "verified" && exactRevision(sha)?.sha === mergedCommit.sha,
      );
    const effectiveMarks = work.shipment === "release" ? releaseMarks : marks;
    const covering =
      land === null ||
      work.shipment === "source" ||
      (work.shipment === "deployment" && channel !== "bus")
        ? undefined
        : effectiveMarks.get(land.sha);
    const confirmedCoverage = confirmedLanding ? covering : undefined;
    const listing = noDeclaredLanding ? listed.get(work.id) : undefined;
    const deployed =
      listing !== undefined &&
      (confirmedCoverage === undefined || listing.order < confirmedCoverage.order)
        ? gitDeployment(listing, "work-list")
        : confirmedCoverage === undefined
          ? null
          : gitDeployment(confirmedCoverage, "landing");
    const heuristicDeployment =
      confirmedLanding || covering === undefined ? null : gitDeployment(covering, "landing");
    const replacement = supersededBy.get(work.id) ?? null;
    const derived = deriveWorkFile({
      channel,
      deployed: storeDeployed || deployed !== null,
      doneAt: doneAt.get(work.file.path)?.at ?? work.file.at,
      frontMatter:
        work.status === "approved" && record?.finishedStatus === "done" ? "done" : work.status,
      landed: merged !== undefined || confirmedLanding,
      publishedSource,
      shipment: work.shipment,
      started:
        record?.startedAt != null ||
        requests.some((request) => ACTIVE_LEDGER_STATES.has(request.state as never)),
      supersededBy: replacement,
      verifySince,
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
      completedAt,
      delivery: {
        deployed,
        heuristicDeployment,
        landing: land,
        onOrigin: land === null || onOrigin === null ? null : onOrigin.has(land.sha),
      },
      deliveryEvidence: derived.deliveryEvidence,
      deliverySource: {
        deployment: storeDeployed ? "store" : deployed === null ? null : "git",
        landing: merged !== undefined ? "store" : confirmedLanding ? "git" : null,
      },
      deliveryVerified: derived.deliveryVerified,
      id: work.id,
      // The item's own activity: a closed item's file edits after it closed (such as bulk
      // front-matter updates) are not activity, and a `last-deploy` point stands for every older
      // commit it contains, so its time counts only for the commit it names.
      latestEvidenceAt: latest([
        CLOSED.has(derived.status) ? completedAt : work.file.at,
        confirmedLanding ? land.at : null,
        coveringTime(deployed, land),
        record?.updatedAt,
        ...linkedRequests.map((request) => request.closed?.at ?? request.updatedAt),
      ]),
      replacement: derived.replacement,
      repository: repository.name,
      requests,
      status: derived.status,
      [statusRepositoryPath]: repository.path,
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

function readRepository(
  git: GitRunner,
  layout: Layout,
  repository: Repository,
  storeWork: StoreWorkSnapshot,
  verifySince: string,
  role: string | null,
  matchesOwner: ((owner: string) => boolean) | null,
): RepositoryItems {
  const channel: DeploymentChannel =
    repository.kind === "game" ? "bus" : repository.kind === "kit" ? "release-tag" : "none";
  const base: RepositoryStatus = {
    deployment: {
      channel,
      status: channel === "none" ? "not-applicable" : "unavailable",
      unreadable: 0,
    },
    kind: repository.kind,
    main: null,
    name: repository.name,
    originMain: null,
    path: repository.path,
    reason: repository.reason,
    roles: repository.roles,
    status: "unavailable",
  };
  if (repository.reason !== null) {
    return { items: [], linked: new Set(), status: base };
  }
  let history: History;
  let mainFiles: MainFiles;
  try {
    history = readHistory(git, repository.path);
    mainFiles = readMainFiles(git, repository.path, WORK_DIRECTORY);
  } catch (error) {
    return {
      items: [],
      linked: new Set(),
      status: { ...base, reason: error instanceof Error ? error.message : String(error) },
    };
  }
  let points: readonly DeployPoint[] = [];
  let deployment: RepositoryStatus["deployment"] = base.deployment;
  if (channel === "bus") {
    const stored = storeWork.deployments.get(repository.name) ?? [];
    points = stored;
    try {
      const bus = readBusDeployments(appLayout(layout, repository.name).busDir);
      points = [...stored, ...bus.points];
      deployment = {
        channel,
        status: stored.length > 0 ? "available" : bus.status,
        unreadable: bus.unreadable,
      };
    } catch {
      deployment = { channel, status: "unavailable", unreadable: 0 };
    }
  } else if (channel === "release-tag") {
    points = releasePoints(history);
    deployment = { channel, status: "available", unreadable: 0 };
  }
  const { items, linked } = repositoryItems(
    git,
    { channel, history, mainFiles, points, repository },
    storeWork,
    verifySince,
    role,
    matchesOwner,
  );
  return {
    items,
    linked,
    status: {
      ...base,
      deployment,
      main: history.main,
      originMain: history.originMain,
      reason: null,
      status: "available",
    },
  };
}

/** Use the status matcher against the store snapshot held by a work command. */
export function workShipmentVerified(
  git: GitRunner,
  layout: Layout,
  repository: Repository,
  store: Store,
  id: string,
): boolean {
  const snapshot = workspaceWorkView(snapshotStoreWork(store), [repository]);
  const { items } = readRepository(
    git,
    layout,
    repository,
    snapshot,
    DEFAULT_VERIFY_SINCE,
    null,
    null,
  );
  return items.some((item) => item.id === id && item.deliveryVerified === true);
}

/** Open imported requests that no work file names: `requested` items of their owner's repository. */
function requestedItems(
  requests: readonly RequestRecord[],
  repositoryOf: (role: string) => Repository | undefined,
): StatusItem[] {
  const items: StatusItem[] = [];
  for (const request of requests) {
    if (request.closed !== null) {
      continue;
    }
    const repository = repositoryOf(request.owner);
    if (repository === undefined) {
      continue;
    }
    const entry = requestEntry(request);
    items.push({
      ...blockage([entry]),
      completedAt: null,
      delivery: { deployed: null, heuristicDeployment: null, landing: null, onOrigin: null },
      deliveryEvidence: null,
      deliverySource: { deployment: null, landing: null },
      deliveryVerified: null,
      id: request.id,
      latestEvidenceAt: latest([request.updatedAt]),
      replacement: null,
      repository: repository.name,
      requests: [entry],
      status: "requested",
      [statusRepositoryPath]: repository.path,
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

/** Preserve work records when a repository or its current work file cannot be read. */
function recordOnlyItem(record: WorkRecord, repository: Repository | undefined): StatusItem {
  const block = record.state === "finished" ? null : record.block;
  const merged = record.evidence.some(({ stage }) => stage === "merged");
  const deployed = record.evidence.some(({ stage }) => stage === "deployed");
  return {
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
    repository: record.repository,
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
    [statusRepositoryPath]: repository?.path ?? null,
    [statusWorkOwner]: record.owner,
    store: record,
    title: null,
    userOriginated: false,
    waitingOnUser: false,
    workFile: null,
  };
}

/** The selected repositories and, for a role scope, the role whose items are kept. */
function selectScope(
  layout: Layout,
  registry: Registry,
  repos: readonly Repository[],
  scope: string,
  generation?: StoreGeneration,
): { repositories: ReadonlySet<Repository>; role: string | null } {
  const select = (matches: (repo: Repository) => boolean, role: string | null = null) => ({
    repositories: new Set(repos.filter(matches)),
    role,
  });
  if (scope === "all") {
    return select(() => true);
  }
  if (scope === "workspace") {
    return select((repo) => repo.kind === "coordinator");
  }
  const delimiter = scope.indexOf(":");
  const type = delimiter === -1 ? null : scope.slice(0, delimiter);
  const id = delimiter === -1 ? scope : scope.slice(delimiter + 1);
  const app = Object.hasOwn(layout.config.apps, id);
  const kit = Object.hasOwn(layout.config.kits, id);
  const storedRole =
    generation === undefined
      ? Object.keys(registry.roles).find((role) => publicRoleName(registry, role) === id)
      : type === "role"
        ? generation.identity.storedRole(id)
        : Object.keys(registry.roles).find((role) => generation.identity.publicName(role) === id);
  const role = storedRole !== undefined;
  const isApp = (repo: Repository) => repo.kind === "game" && repo.name === id;
  const isKit = (repo: Repository) => repo.kind === "kit" && repo.name === id;
  const ownsRole = (repo: Repository) =>
    storedRole !== undefined && repo.roles.includes(storedRole);
  if (type === "app" && app) {
    return select(isApp);
  }
  if (type === "kit" && kit) {
    return select(isKit);
  }
  if (type === "role" && role) {
    return select(ownsRole, storedRole);
  }
  if (type === null) {
    const workspace = repos.find((repo) => repo.kind === "coordinator" && repo.name === id);
    const roleRepo = repos.find(ownsRole);
    const kitRoleAlias = kit && roleRepo !== undefined && isKit(roleRepo);
    const workspaceRoleAlias = workspace === roleRepo && workspace?.roles.length === 1;
    const choices = [
      app,
      kit,
      role && !kitRoleAlias,
      workspace !== undefined && !workspaceRoleAlias,
    ];
    if (choices.filter(Boolean).length > 1) {
      const selectors = [
        ...(app ? [`app:${id}`] : []),
        ...(kit ? [`kit:${id}`] : []),
        ...(role ? [`role:${id}`] : []),
        ...(workspace === undefined ? [] : ["workspace"]),
      ];
      throw new StatusUsageError(`--scope is ambiguous; use ${selectors.join(" or ")}`);
    }
    if (app) {
      return select(isApp);
    }
    if (kit) {
      return select(isKit);
    }
    if (role) {
      return select(ownsRole, storedRole);
    }
    if (workspace !== undefined) {
      return select((repo) => repo === workspace);
    }
  }
  throw new StatusUsageError(
    "--scope must name a configured app (app:ID), kit (kit:ID), registered role (role:KEY), workspace or all",
  );
}

/** Collect, derive and filter the status of every selected repository's items. */
export function collectStatus(
  context: StatusContext,
  coordinatorRoot: string,
  options: StatusOptions,
): StatusReport {
  const { generation } = context;
  ensure(generation === undefined || generation.layout.root === coordinatorRoot, "cutover-root");
  const layout = generation?.layout ?? loadLayout(coordinatorRoot);
  const registry = generation?.readRegistry() ?? readRegistry(layout);
  const repos = repositories(context, layout, registry);
  const selected = selectScope(layout, registry, repos, options.scope, generation);
  const storeWork = workspaceWorkView(readStoreWork(context.io.env, layout, generation), repos);
  const repositoriesByName = Map.groupBy(repos, (repo) => repo.name);
  const repositoriesByRole = new Map(
    repos.flatMap((repo) => repo.roles.map((role) => [role, repo])),
  );
  const coordinator = repos.find((repo) => repo.kind === "coordinator");
  const refRepository = (name: string, owner: string | null) => {
    const matches =
      repositoriesByName.get(name) ?? repos.filter((repo) => repo.previousName === name);
    if (matches?.length === 1) {
      return matches[0];
    }
    const ownerRepository = owner === null ? undefined : repositoriesByRole.get(owner);
    return ownerRepository?.name === name ? ownerRepository : undefined;
  };
  const reports = repos
    .filter((repo) => selected.repositories.has(repo))
    .map((repo) =>
      readRepository(
        context.git,
        layout,
        repo,
        storeWork,
        options.verifySince,
        selected.role,
        repositoriesByName.get(repo.name)!.length === 1
          ? null
          : (owner) => repositoriesByRole.get(owner) === repo,
      ),
    );
  const linked = new Set(reports.flatMap((report) => [...report.linked]));
  const repositoryOf = (role: string) => {
    const repo = repositoriesByRole.get(role) ?? coordinator;
    return repo !== undefined && selected.repositories.has(repo) ? repo : undefined;
  };
  const inScope = (role: string) =>
    options.scope === "all" ||
    (selected.role === null ? repositoryOf(role) !== undefined : selected.role === role);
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
    closedAt: request.closed?.at ?? null,
    repository: repositoriesByRole.get(request.owner)?.name ?? null,
    summary: request.summary,
    work: requestWork(request),
  }));
  const questions = storeWork.questions.filter((question) => inScope(question.role));
  const pendingQuestions = questions.filter(({ state }) => state === "pending");
  const unread = storeWork.unread.filter(({ to }) => inScope(to));
  const appInScope = (id: string) =>
    [...selected.repositories].some((repo) => repo.name === id && repo.kind === "game");
  const refInScope = (name: string, id: string, owner: string | null) => {
    const repo = refRepository(name, storeWork.records.get(`${name}\n${id}`)?.owner ?? owner);
    return repo !== undefined && selected.repositories.has(repo);
  };
  const activeHolds = storeWork.holds.filter((hold) => {
    if (options.scope === "all") {
      return true;
    }
    const target = hold.policy?.target;
    if (target?.kind === "work") {
      return refInScope(target.repository, target.id, null);
    }
    const [kind, id] = hold.scope.split(":");
    if ((kind === "app" || kind === "game") && id !== undefined) {
      return appInScope(id);
    }
    if (hold.source === "approval-ledger") {
      return (
        (hold.role !== null && inScope(hold.role)) ||
        hold.scope
          .slice(5)
          .split(",")
          .some((ref) => {
            const [name, workId] = ref.split(":");
            return workId !== undefined && refInScope(name!, workId, hold.role);
          })
      );
    }
    return hold.role !== null && inScope(hold.role);
  });
  const workItems = reports.flatMap((report) => report.items);
  const attached = new Set(workItems.map((item) => item.store));
  const recordsWithoutFiles = [...storeWork.records.values()].flatMap((record) => {
    const repo = refRepository(record.repository, record.owner);
    return !attached.has(record) &&
      (options.scope === "all" || (repo !== undefined && selected.repositories.has(repo))) &&
      (selected.role === null || record.owner === selected.role)
      ? [recordOnlyItem(record, repo)]
      : [];
  });
  const questionsByItem = new Map<string, QuestionView[]>();
  for (const question of storeWork.questions) {
    const repository = repositoriesByRole.get(question.role);
    const refs =
      question.dependsOn ??
      question.codex?.dependsOn ??
      (inScope(question.role) && repository !== undefined && question.work !== null
        ? [{ id: question.work, repository: repository.name }]
        : []);
    for (const ref of refs) {
      const repo = refRepository(ref.repository, question.role);
      if (repo === undefined) {
        continue;
      }
      const key = `${repo.path}\n${ref.id}`;
      const belonging = questionsByItem.get(key) ?? [];
      belonging.push(question);
      questionsByItem.set(key, belonging);
    }
  }
  let items = [
    ...workItems,
    ...recordsWithoutFiles,
    ...requestedItems(unmatched, repositoryOf),
  ].map((item) => {
    const belonging = questionsByItem.get(`${item[statusRepositoryPath]}\n${item.id}`);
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
  const order = new Map(repos.map((repo, index) => [repo.path, index]));
  items.sort(
    (left, right) =>
      (order.get(left[statusRepositoryPath] ?? "") ?? repos.length) -
        (order.get(right[statusRepositoryPath] ?? "") ?? repos.length) ||
      left.repository.localeCompare(right.repository) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  const timed = (field: "latestEvidenceAt" | "completedAt") =>
    items
      .flatMap((item) => {
        const at = item[field];
        return recent(at) ? [{ at, id: item.id, repository: item.repository }] : [];
      })
      .sort((left, right) => right.at.localeCompare(left.at));
  const report: StatusReport = {
    activeHolds,
    coordinator: {
      root: layout.root,
      store: storeWork.state,
    },
    filters: options,
    items: items.filter((item) => !CLOSED.has(item.status) || recent(item.latestEvidenceAt)),
    pendingQuestions,
    recentActivity: timed("latestEvidenceAt"),
    recentCompletions: timed("completedAt"),
    repositories: reports.map((report) => report.status),
    schema: STATUS_SCHEMA,
    unmatchedRequests,
    unread,
  };
  if (generation === undefined && !Object.values(registry.roles).some((role) => role.publicName)) {
    return report;
  }
  const publicName = (role: string) =>
    Object.hasOwn(registry.roles, role)
      ? (generation?.identity.publicName(role) ?? publicRoleName(registry, role))
      : role;
  const publicRole = (role: string | null) => (role === null ? null : publicName(role));
  const publicRequest = (entry: RequestEntry): RequestEntry => ({
    ...entry,
    owner: publicName(entry.owner),
    requiredOwner: publicRole(entry.requiredOwner),
  });
  return {
    ...report,
    activeHolds: report.activeHolds.map((hold) => publicHold(hold, publicName)),
    items: report.items.map((item) => ({
      ...item,
      owner: publicRole(item.owner),
      requests: item.requests.map(publicRequest),
      [statusWorkOwner]: publicRole(item[statusWorkOwner] ?? null),
      store: item.store && displayWork(item.store, publicName),
    })),
    pendingQuestions: report.pendingQuestions.map((question) =>
      publicQuestion(question, publicName),
    ),
    repositories: report.repositories.map((repo) => ({
      ...repo,
      roles: repo.roles.map(publicName),
    })),
    unmatchedRequests: report.unmatchedRequests.map((entry) => ({
      ...entry,
      ...publicRequest(entry),
    })),
    unread: report.unread.map((message) => ({
      ...message,
      from: publicName(message.from),
      to: publicName(message.to),
      wake: {
        ...message.wake,
        blocker: message.wake.blocker && {
          ...message.wake.blocker,
          owner: publicRole(message.wake.blocker.owner),
        },
      },
    })),
  };
}

/** True when any source or selected repository could not be read; the command then exits 1. */
export function incomplete(report: StatusReport): boolean {
  return (
    report.coordinator.store.status === "unavailable" ||
    report.repositories.some(
      (repo) =>
        repo.status === "unavailable" ||
        repo.deployment.status === "unavailable" ||
        repo.deployment.unreadable > 0,
    )
  );
}
