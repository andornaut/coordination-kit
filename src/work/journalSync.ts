// Git work sync: a project's work journal, shared on the journal branch of the project's checkout.
// `work sync` runs it on request, and every work transition runs it after recording its change when
// the project enables `workSync`.
import { join } from "node:path";

import { JsonSyntaxError, readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { LockBusy, withLock } from "../core/files/lock.ts";
import { GIT_OBJECT_ID } from "../core/ids.ts";
import { isRecord } from "../core/validate.ts";
import { withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { workFileFieldFindings } from "../workfiles/check.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { readMainWorkFile } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { errorText } from "./failure.ts";
import { branchWorkFiles, readWorkFile } from "./itemFiles.ts";
import {
  appendEntries,
  entryKey,
  type Item,
  type Journal,
  localItems,
  renameJournal,
  validate,
  validItems,
} from "./journal.ts";
import { ITEM_ID, type Project, projectCheckout, projectRemote } from "./projects.ts";
import { cursorPath, journalBranch, reconcile, type Resolution, transport } from "./sync.ts";

/**
 * The sync cursor of one project in this clone. `conflicts` lists the items that diverged and stay
 * conflicts until `work sync --resolve` settles them.
 */
interface Cursor {
  schema: 1;
  repository: string;
  tip: string | null;
  conflicts?: string[];
}
/**
 * One run over a project's journal: the store, the project, its cursor file and the saved cursor.
 */
interface Run {
  readonly project: Project;
  readonly context: WorkContext;
  readonly cursor: Cursor;
  readonly path: string;
  readonly store: Store;
}

function invalidCursor(path: string, repository: string): ReasonedStoreError {
  return new ReasonedStoreError(
    "work-cursor-invalid",
    reasonLine(`${path} is not a schema 1 sync cursor of ${repository}`),
  );
}

/** Whether a parsed value is a schema 1 cursor of `repository`. Unknown keys stay readable. */
function isCursor(value: unknown, repository: string): value is Cursor {
  if (!isRecord(value) || value.schema !== 1 || value.repository !== repository) {
    return false;
  }
  if (value.tip !== null && (typeof value.tip !== "string" || !GIT_OBJECT_ID.test(value.tip))) {
    return false;
  }
  if (value.conflicts === undefined) {
    return true;
  }
  return (
    Array.isArray(value.conflicts) &&
    value.conflicts.every((id: unknown) => typeof id === "string" && ITEM_ID.test(id)) &&
    new Set(value.conflicts).size === value.conflicts.length
  );
}

function readCursor(path: string, repository: string): Cursor {
  let saved: unknown;
  try {
    saved = readJsonIfExists(path);
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw invalidCursor(path, repository);
    }
    throw error;
  }
  // The first run starts from an empty cursor: no tip. A present null is malformed, not absent.
  const cursor: unknown = saved === undefined ? { repository, schema: 1, tip: null } : saved;
  if (!isCursor(cursor, repository)) {
    throw invalidCursor(path, repository);
  }
  return cursor;
}

/** The store's items of the project, as recorded. */
function storeItems(run: Run): Journal {
  const { project, store } = run;
  return localItems(store, project.id);
}

/**
 * Whether item `id` has a work file where `readWorkFile` finds one. A work item exists only while
 * it does; an unreadable file counts as present, so sync reports it.
 */
function hasWorkFile(context: WorkContext, project: Project): (id: string) => boolean {
  const known = new Map<string, boolean>();
  let own: ReadonlySet<string> | undefined;
  const onBranches = () => {
    const { files, unreadable } = branchWorkFiles(context.git, project, () => undefined);
    return new Set([...files.keys(), ...unreadable]);
  };
  return (id) => {
    if (!known.has(id)) {
      let present: boolean;
      try {
        present =
          readMainWorkFile(context.git, project, id) !== null || (own ??= onBranches()).has(id);
      } catch (error) {
        if (!(error instanceof StoreError && error.code === "work-file-invalid")) {
          throw error;
        }
        present = true;
      }
      known.set(id, present);
    }
    return known.get(id)!;
  };
}

/** The local journal: the store's items of the project that have a work file, validated. */
function readLocal(run: Run, exists: (id: string) => boolean): Journal {
  const items: Journal = new Map([...storeItems(run)].filter(([id]) => exists(id)));
  validate(items, run.project.id, "the local store");
  return items;
}

function saveCursor(
  run: Run,
  cursor: { readonly conflicts: readonly string[]; readonly tip: string | null },
) {
  writeJsonDurable(run.path, {
    ...(cursor.conflicts.length > 0 ? { conflicts: cursor.conflicts } : {}),
    repository: run.project.id,
    schema: 1,
    tip: cursor.tip,
  });
}

/**
 * An item `work sync` did not share for a reason `--resolve` does not settle: its work file breaks
 * `check`'s field rules or differs in owner or status, or it depends on an item that did not sync.
 */
interface Invalid {
  readonly id: string;
  readonly code: string;
  readonly message: string;
}

/**
 * Whether a journal item may merge: it must match its work file in owner and status. A file that breaks
 * `check`'s field rules is recorded in `invalid`.
 */
function matchesWorkFile(
  context: WorkContext,
  project: Project,
  item: Item,
  invalid: Invalid[],
): boolean {
  let file;
  try {
    file = readWorkFile(context.git, project, item.id);
  } catch (error) {
    // An unreadable work file matches no journal item: it reconciles as a conflict.
    if (error instanceof StoreError && error.code === "work-file-invalid") {
      invalid.push({
        code: error.code,
        id: item.id,
        message: error instanceof ReasonedStoreError ? error.reason : error.code,
      });
      return false;
    }
    throw error;
  }
  if (!file) {
    invalid.push({
      code: "work-file-missing",
      id: item.id,
      message: "the item has no work file on the default branch",
    });
    return false;
  }
  const findings = workFileFieldFindings(
    { frontMatter: parseFrontMatter(file.text), path: file.path, stem: item.id, text: file.text },
    project,
  );
  if (findings.length > 0) {
    invalid.push(...findings.map(({ code, message }) => ({ code, id: item.id, message })));
    return false;
  }
  const owner = workOwner(project, file.fields);
  const finish = item.entries.find((e) => e.kind === "work.finished");
  const disposition = finish ? (finish.data.status ?? "done") : null;
  const mismatch = (message: string) => {
    invalid.push({ code: "work-file-mismatch", id: item.id, message });
    return false;
  };
  if (!owner || !item.entries.every((e) => !e.data.owner || e.data.owner === owner)) {
    return mismatch("the journal's owner differs from the work file's owner");
  }
  const matches = disposition
    ? file.status === disposition ||
      (disposition === "done" && (file.status === "approved" || file.status === "proposed"))
    : file.status === "approved" || file.status === "proposed" || file.status === "done";
  return matches || mismatch(`the work file's status ${file.status ?? "(none)"} differs`);
}

/** What a fetch of the journal branch found from the cursor's tip `base`. */
type Fetched = ReturnType<ReturnType<typeof transport>["fetch"]> & { readonly base: string | null };

/**
 * Reconcile the local items with the published ones, without a fetch when `known` still fits the
 * cursor, and import what the store lacks. `syncJournal` publishes the result.
 */
function importJournal(
  run: Run,
  resolve: ReadonlyMap<string, Resolution>,
  known: Fetched | undefined,
) {
  const { context, cursor, project, store } = run;
  const { env, layout } = context;
  const repository = project.id;
  const git = transport(
    project.checkout ?? layout.root,
    env,
    projectRemote(project),
    journalBranch(project),
  );
  const fetched =
    known?.base === cursor.tip ? known : { ...git.fetch(cursor.tip), base: cursor.tip };
  const { restart, tip } = fetched;
  // A branch deleted or renamed after this clone last saw it starts a fresh journal, and a journal
  // another clone restarted from that tip replaces it: both reconcile from an empty base.
  const previousTip = restart ?? (cursor.tip !== null && tip === null ? cursor.tip : null);
  const newJournal = previousTip === null ? null : { previousTip };
  const exists = hasWorkFile(context, project);
  const recorded = canonicalJson([...storeItems(run)]);
  const items = readLocal(run, exists);
  // Items recorded under a former project or role name read under the current one.
  const renames = store.renames();
  const current = (items: Journal) =>
    renames === undefined ? items : renameJournal(renames, items);
  // Published items the current rules refuse, such as one whose ID is not a work ID, take no part
  // in the reconcile and stay published as they are.
  const published = current(git.read(tip));
  const remote = validItems(published, repository);
  // After a restart the old journal still says which published entries this clone saw. A tip
  // this clone no longer holds says nothing: the sync starts as the first one does.
  const seen =
    cursor.tip !== null && git.has(cursor.tip) ? current(git.read(cursor.tip)) : new Map();
  const base = new Map(
    [...validItems(seen, repository)].filter(([id]) => remote.has(id) || !published.has(id)),
  );
  const invalid: Invalid[] = [];
  const { conflicts, diverged, incoming, merged, resolved } = reconcile(
    base,
    items,
    remote,
    (item) => matchesWorkFile(context, project, item, invalid),
    { exists, held: new Set(cursor.conflicts ?? []), resolve, restarted: newJournal !== null },
  );
  validate(merged, repository, "the merged journal");
  for (const [id, item] of published) {
    if (!merged.has(id)) {
      merged.set(id, item);
    }
  }
  // Only diverged items are conflicts, which `--resolve` settles; every other item held back is
  // listed in `invalid` with its cause.
  const reported = new Set(invalid.map(({ id }) => id));
  for (const id of conflicts) {
    if (!diverged.includes(id) && !reported.has(id)) {
      invalid.push({
        code: "work-parent-conflict",
        id,
        message: "the item depends on an item that did not sync",
      });
    }
  }
  store.transaction(() => {
    if (recorded !== canonicalJson([...storeItems(run)])) {
      throw new ReasonedStoreError(
        "work-local-changed",
        "work was recorded during the sync; sync again",
      );
    }
    // Imports only append: a start or close the store already holds stays.
    for (const [id, entries] of incoming) {
      const item = merged.get(id)!;
      appendEntries(
        store,
        item,
        entries.filter((entry) => store.event(entryKey(item, entry)) === undefined),
      );
    }
  });
  return {
    diverged,
    exists,
    fetched,
    git,
    invalid,
    merged,
    newJournal,
    previousTip,
    remote,
    resolved,
  };
}

function syncJournal(run: Run, resolve: ReadonlyMap<string, Resolution>, known?: Fetched) {
  const { diverged, exists, fetched, git, invalid, merged, newJournal, previousTip, resolved } =
    importJournal(run, resolve, known);
  const { tip } = fetched;
  if (tip) {
    git.pin(tip);
  }
  // A resolved item stays held until its resolution is published.
  saveCursor(run, { conflicts: [...diverged, ...resolved].sort(), tip });
  const pushed = git.publish(merged, tip, previousTip);
  git.pin(pushed);
  saveCursor(run, { conflicts: diverged, tip: pushed });
  return {
    conflicts: diverged,
    invalid: invalid.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    items: readLocal(run, exists).size,
    newJournal,
    repository: run.project.id,
    resolved,
    schema: 1,
    tip: pushed,
  };
}

/** The result of one sync: the items shared, the published tip and what needs handling. */
export type SyncResult = ReturnType<typeof syncJournal>;

/** Whether the project sets `workSync` in coordination-kit.json. */
export function sharesWork({ layout }: Pick<WorkContext, "layout">, project: Project): boolean {
  return layout.config.projects[project.id]?.workSync === true;
}

/** Refuse a project that does not share its work. */
function requireWorkSync(context: WorkContext, project: Project): void {
  if (!sharesWork(context, project)) {
    throw new ReasonedStoreError(
      "work-sync-disabled",
      `project ${project.id} does not enable work sync; set projects.${project.id}.workSync to true in ` +
        "coordination-kit.json",
    );
  }
}

/** How many times a sync runs again after the remote branch moved during its push. */
const PUSH_ATTEMPTS = 3;

/** Run `body` under the sync lock with what reads the project's saved cursor into a run. */
async function withJournal<T>(
  context: WorkContext,
  project: Project,
  body: (run: () => Run) => T,
): Promise<T> {
  requireWorkSync(context, project);
  projectCheckout(project);
  return withStore(context, (store) => {
    const { varDir } = context.layout;
    const path = cursorPath(varDir, project.id);
    return syncLocked(join(varDir, "work-sync.lock"), () =>
      body(() => ({ context, cursor: readCursor(path, project.id), path, project, store })),
    );
  });
}

/**
 * Sync the project's journal under the sync lock: the one run `work sync` and each transition use.
 * A push rejected because the remote branch moved fetches and reconciles again, up to
 * `PUSH_ATTEMPTS` times. `resolve` settles conflicting items. The first attempt uses `fetched`, what
 * `pullJournal` just found, instead of a fetch.
 */
export async function syncProject(
  context: WorkContext,
  project: Project,
  resolve: ReadonlyMap<string, Resolution> = new Map(),
  fetched?: Fetched,
): Promise<SyncResult> {
  return withJournal(context, project, (run) => {
    const held = run().cursor.conflicts ?? [];
    for (const id of resolve.keys()) {
      if (!held.includes(id)) {
        throw new ReasonedStoreError(
          "work-resolve-unneeded",
          `${id} is not a conflict this clone holds; only a conflict sync reported resolves`,
        );
      }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return syncJournal(run(), resolve, attempt === 1 ? fetched : undefined);
      } catch (error) {
        const moved = error instanceof StoreError && error.code === "work-push-unconfirmed";
        if (!moved || attempt >= PUSH_ATTEMPTS) {
          throw error;
        }
      }
    }
  });
}

/** Run `body` under the sync lock; a lock another sync holds is the transient `work-sync-busy`. */
function syncLocked<T>(path: string, body: () => T): T {
  try {
    return withLock(path, body, { nonBlocking: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new ReasonedStoreError("work-sync-busy", "another work sync holds the lock");
    }
    throw error;
  }
}

/** Whether a sync result has items that need handling: conflicting or invalid. */
export function syncProblems(result: SyncResult): boolean {
  return result.conflicts.length > 0 || result.invalid.length > 0;
}

/**
 * Sync failures a later retry can clear: a fetch or push that could not reach the remote, a push
 * rejected because the remote branch kept moving, the store or the sync lock held by another
 * process, and local work recorded during the sync. They leave a transition's sync pending and
 * exit 1 from `work sync`. Every other failure, including refused credentials, needs handling.
 */
export const SYNC_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "journal-busy",
  "work-local-changed",
  "work-push-unconfirmed",
  "work-remote-unreachable",
  "work-sync-busy",
]);

/**
 * What the sync after a transition did: `synced`; `problems`, with conflicting or invalid items;
 * `pending` after a transient failure; or `refused` after any other failure.
 */
export type SyncNote =
  ({ readonly status: "problems" | "synced" } & Omit<SyncResult, "schema">) | SyncFailure;
interface SyncFailure {
  readonly status: "pending" | "refused";
  readonly code: string;
  readonly reason?: string;
}

function syncFailure(error: unknown): SyncFailure {
  if (error instanceof StoreError) {
    const reason = error instanceof ReasonedStoreError ? error.reason : "";
    return {
      code: error.code,
      ...(reason === "" ? {} : { reason }),
      status: SYNC_TRANSIENT_CODES.has(error.code) ? "pending" : "refused",
    };
  }
  return { code: "work-sync-failed", reason: errorText(error).slice(0, 200), status: "refused" };
}

/** What `pullJournal` found, for the sync after the transition: the valid items, or its failure. */
export type Pulled =
  { readonly fetched: Fetched; readonly published: Journal } | { readonly failure: SyncFailure };

/**
 * Import the published journal before a transition records its change, or null when the project
 * does not enable work sync. It publishes nothing, and a failure never stops the transition.
 */
export async function pullJournal(context: WorkContext, project: Project): Promise<Pulled | null> {
  if (!sharesWork(context, project)) {
    return null;
  }
  try {
    return await withJournal(context, project, (run) => {
      const { fetched, remote } = importJournal(run(), new Map(), undefined);
      return { fetched, published: remote };
    });
  } catch (error) {
    return { failure: syncFailure(error) };
  }
}

/**
 * Sync the project's journal after a transition recorded its change, or null when the project does
 * not enable work sync. A failure never undoes the change: a transient one is `pending` until the
 * next transition or `work sync` retries; any other is `refused`. After a `pulled` journal it does
 * not fetch again, and a failed pull is its result.
 */
export async function syncAfter(
  context: WorkContext,
  project: Project,
  pulled: Pulled | null = null,
): Promise<SyncNote | null> {
  if (!sharesWork(context, project)) {
    return null;
  }
  if (pulled !== null && "failure" in pulled) {
    return pulled.failure;
  }
  try {
    const synced = await syncProject(context, project, new Map(), pulled?.fetched);
    const { conflicts, invalid, items, newJournal, repository, resolved, tip } = synced;
    return {
      conflicts,
      invalid,
      items,
      newJournal,
      repository,
      resolved,
      status: syncProblems(synced) ? "problems" : "synced",
      tip,
    };
  } catch (error) {
    return syncFailure(error);
  }
}

/** Whether the sync after a transition needs handling, so the transition exits 1. */
export function syncNeedsHandling(note: SyncNote | null): boolean {
  return note !== null && note.status !== "synced" && note.status !== "pending";
}
