// Git work sync: an app's work journal, shared on the journal branch of the app's checkout. `work
// sync` runs it on request, and every work transition runs it after recording its change when the
// app enables `workSync`.
import { join } from "node:path";

import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { LockBusy, withLock } from "../core/files/lock.ts";
import { withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { workFileFieldFindings } from "../workfiles/check.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { type App, appCheckout, appRemote } from "./apps.ts";
import type { WorkContext } from "./context.ts";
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
import { readMainWorkFile } from "./live.ts";
import { cursorPath, journalBranch, reconcile, type Resolution, transport } from "./sync.ts";

/**
 * The sync cursor of one app in this clone. `conflicts` lists the items that diverged and stay
 * conflicts until `work sync --resolve` settles them.
 */
interface Cursor {
  schema: 1;
  repository: string;
  tip: string | null;
  firstPushPending?: true;
  conflicts?: string[];
}
/** One run over an app's journal: the store, the app, its cursor file and the saved cursor. */
interface Run {
  readonly app: App;
  readonly context: WorkContext;
  readonly cursor: Cursor;
  readonly path: string;
  readonly store: Store;
}

function readCursor(path: string, repository: string): Cursor {
  // The first run starts from an empty cursor: no tip.
  const saved = readJsonIfExists(path) as Cursor | undefined;
  const cursor: Cursor = saved ?? { repository, schema: 1, tip: null };
  if (cursor.schema !== 1 || cursor.repository !== repository) {
    throw new ReasonedStoreError(
      "work-cursor-invalid",
      `${path} is not a schema 1 sync cursor of ${repository}`,
    );
  }
  return cursor;
}

/** The store's items of the app, as recorded. */
function storeItems(run: Run): Journal {
  const { app, store } = run;
  return localItems(store, app.id);
}

/**
 * Whether item `id` has a work file on the app's default branch. A work item exists only while
 * it does; an unreadable file counts as present, so sync reports it.
 */
function hasWorkFile(context: WorkContext, app: App): (id: string) => boolean {
  const known = new Map<string, boolean>();
  return (id) => {
    if (!known.has(id)) {
      let present: boolean;
      try {
        present = readMainWorkFile(context.git, app, id) !== null;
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

/** The local journal: the store's items of the app that have a work file, validated. */
function readLocal(run: Run, exists: (id: string) => boolean): Journal {
  const items: Journal = new Map([...storeItems(run)].filter(([id]) => exists(id)));
  validate(items, run.app.id, "the local store");
  return items;
}

function saveCursor(
  run: Run,
  cursor: { readonly conflicts: readonly string[]; readonly tip: string | null },
  firstPushPending = run.cursor.firstPushPending === true,
) {
  writeJsonDurable(run.path, {
    ...(cursor.conflicts.length > 0 ? { conflicts: cursor.conflicts } : {}),
    ...(firstPushPending ? { firstPushPending: true } : {}),
    repository: run.app.id,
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
 * Whether a journal item may merge: it must match its work file on main in owner and status. A
 * file that breaks `check`'s field rules is recorded in `invalid`.
 */
function matchesWorkFile(context: WorkContext, app: App, item: Item, invalid: Invalid[]): boolean {
  let file;
  try {
    file = readMainWorkFile(context.git, app, item.id);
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
    app,
  );
  if (findings.length > 0) {
    invalid.push(...findings.map(({ code, message }) => ({ code, id: item.id, message })));
    return false;
  }
  const owner = workOwner(app, file.fields);
  const finish = item.entries.find((e) => e.kind === "work.finished");
  const disposition = finish ? (finish.data.status ?? "done") : null;
  const mismatch = (message: string) => {
    invalid.push({ code: "work-file-mismatch", id: item.id, message });
    return false;
  };
  if (!owner || !item.entries.every((e) => !e.data.owner || e.data.owner === owner)) {
    return mismatch("the journal's owner differs from the work file's owner on the default branch");
  }
  const matches = disposition
    ? file.status === disposition ||
      (disposition === "done" && (file.status === "approved" || file.status === "proposed"))
    : file.status === "approved" || file.status === "proposed" || file.status === "done";
  return matches || mismatch(`the work file's status ${file.status ?? "(none)"} differs`);
}

function syncJournal(run: Run, resolve: ReadonlyMap<string, Resolution>) {
  const { app, context, cursor, store } = run;
  const { env, layout } = context;
  const repository = app.id;
  const git = transport(app.checkout ?? layout.root, env, appRemote(app), journalBranch(app));
  const { restart, tip } = git.fetch(cursor.tip);
  // A branch deleted or renamed after this clone last saw it starts a fresh journal, and a journal
  // another clone restarted from that tip replaces it: both reconcile from an empty base.
  const previousTip = restart ?? (cursor.tip !== null && tip === null ? cursor.tip : null);
  const newJournal = previousTip === null ? null : { previousTip };
  const exists = hasWorkFile(context, app);
  const recorded = canonicalJson([...storeItems(run)]);
  const items = readLocal(run, exists);
  // Items recorded under a former app or crew name read under the current one.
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
    (item) => matchesWorkFile(context, app, item, invalid),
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
        entries.filter((entry) => store.eventByKey(entryKey(item, entry)) === undefined),
      );
    }
  });
  if (tip) {
    git.pin(tip);
  }
  // A resolved item stays held until its resolution is published.
  saveCursor(run, { conflicts: [...diverged, ...resolved].sort(), tip }, tip === null);
  const pushed = git.publish(merged, tip, previousTip);
  git.pin(pushed);
  saveCursor(run, { conflicts: diverged, tip: pushed }, false);
  return {
    conflicts: diverged,
    invalid: invalid.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    items: readLocal(run, exists).size,
    newJournal,
    repository,
    resolved,
    schema: 1,
    tip: pushed,
  };
}

/** The result of one sync: the items shared, the published tip and what needs handling. */
export type SyncResult = ReturnType<typeof syncJournal>;

/** Refuse an app that does not set `workSync` in coordination-kit.json. */
export function requireWorkSync(context: WorkContext, app: App): void {
  if (context.layout.config.apps[app.id]?.workSync !== true) {
    throw new ReasonedStoreError(
      "work-sync-disabled",
      `app ${app.id} does not enable work sync; set apps.${app.id}.workSync to true in ` +
        "coordination-kit.json",
    );
  }
}

/** How many times a sync runs again after the remote branch moved during its push. */
const PUSH_ATTEMPTS = 3;

/**
 * Sync the app's journal under the sync lock: the one run `work sync` and each transition use.
 * A push rejected because the remote branch moved fetches and reconciles again, up to
 * `PUSH_ATTEMPTS` times. `resolve` settles conflicting items.
 */
export async function syncApp(
  context: WorkContext,
  app: App,
  resolve: ReadonlyMap<string, Resolution> = new Map(),
): Promise<SyncResult> {
  requireWorkSync(context, app);
  appCheckout(app);
  return withStore(context, (store) => {
    const { layout } = context;
    const path = cursorPath(layout.varDir, app.id);
    return withLock(
      join(layout.varDir, "work-sync.lock"),
      () => {
        const held = readCursor(path, app.id).conflicts ?? [];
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
            return syncJournal(
              { app, context, cursor: readCursor(path, app.id), path, store },
              resolve,
            );
          } catch (error) {
            const moved = error instanceof StoreError && error.code === "work-push-unconfirmed";
            if (!moved || attempt >= PUSH_ATTEMPTS) {
              throw error;
            }
          }
        }
      },
      { nonBlocking: true },
    );
  });
}

/** Whether a sync result has items that need handling: conflicting or invalid. */
export function syncProblems(result: SyncResult): boolean {
  return result.conflicts.length > 0 || result.invalid.length > 0;
}

/**
 * Sync failures a later retry can clear, which leave a transition's sync pending: a fetch or push
 * that could not reach the remote, a push rejected because the remote branch kept moving, the
 * store or the sync lock held by another process, and local work recorded during the sync. Every
 * other failure, including refused credentials, needs handling.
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
  | ({ readonly status: "problems" | "synced" } & Omit<SyncResult, "schema">)
  | { readonly status: "pending" | "refused"; readonly code: string; readonly reason?: string };

/**
 * Sync the app's journal after a transition recorded its change, or null when the app does not
 * enable work sync. A failure never undoes the change: a transient one is `pending` until the next
 * transition or `work sync` retries; any other is `refused`.
 */
export async function syncAfter(context: WorkContext, app: App): Promise<SyncNote | null> {
  if (context.layout.config.apps[app.id]?.workSync !== true) {
    return null;
  }
  try {
    const synced = await syncApp(context, app);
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
    if (error instanceof LockBusy) {
      return {
        code: "work-sync-busy",
        reason: "another work sync holds the lock",
        status: "pending",
      };
    }
    if (error instanceof StoreError) {
      const reason = error instanceof ReasonedStoreError ? error.reason : "";
      return {
        code: error.code,
        ...(reason === "" ? {} : { reason }),
        status: SYNC_TRANSIENT_CODES.has(error.code) ? "pending" : "refused",
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { code: "work-sync-failed", reason: message.slice(0, 200), status: "refused" };
  }
}

/** Whether the sync after a transition needs handling, so the transition exits 1. */
export function syncNeedsHandling(note: SyncNote | null): boolean {
  return note !== null && note.status !== "synced" && note.status !== "pending";
}
