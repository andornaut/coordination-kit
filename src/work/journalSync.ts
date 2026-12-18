// Git work sync: an app's work journal, shared on the journal branch of the app's checkout. `work
// sync` runs it on request, and every work transition runs it after recording its change when the
// app enables `workSync`.
import { join } from "node:path";

import { rootApp } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { LockBusy, withLock } from "../core/files/lock.ts";
import { withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { workFileFieldFindings } from "../workfiles/check.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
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
} from "./journal.ts";
import { canonicalOwner, readMainWorkFile } from "./live.ts";
import { cursorPath, journalBranch, reconcile, type Resolution, transport } from "./sync.ts";

/**
 * The sync cursor of one app in this clone. `conflicts` lists the items that diverged and stay
 * conflicts until `work sync --resolve` settles them. A cursor written before Coordination Kit 22
 * may hold `adopted`, which is ignored: those items read as resolved to the published form.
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
  ensure(cursor.schema === 1 && cursor.repository === repository, "work-cursor-invalid");
  return cursor;
}

/** The store's items of the app, as recorded. */
function storeItems(run: Run): Journal {
  const { app, context, store } = run;
  return localItems(store, app.id, { rootApp: rootApp(context.layout) });
}

/** The local journal: the store's items of the app, validated. */
function readLocal(run: Run): Journal {
  const items = storeItems(run);
  validate(items, run.app.id, run.app.roles);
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

/** A work file that breaks `check`'s field rules, which `work sync` does not share. */
interface Invalid {
  readonly id: string;
  readonly code: string;
  readonly message: string;
}

/**
 * Whether a journal item may merge: a proposed item's journal is its own record, and a work-file
 * item must match its file on main in owner and status. A file that breaks `check`'s field rules
 * is recorded in `invalid`.
 */
function matchesWorkFile(context: WorkContext, app: App, item: Item, invalid: Invalid[]): boolean {
  if (item.entries.some((entry) => entry.kind.startsWith("project-task."))) {
    return true;
  }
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
  const owner = canonicalOwner(app, file);
  const finish = item.entries.find((e) => e.kind === "work.finished");
  const disposition = finish ? (finish.data.status ?? "done") : null;
  if (!owner || !item.entries.every((e) => !e.data.owner || e.data.owner === owner)) {
    return false;
  }
  if (disposition) {
    return (
      file.status === disposition ||
      (disposition === "done" && (file.status === "approved" || file.status === "proposed"))
    );
  }
  return file.status === "approved" || file.status === "proposed" || file.status === "done";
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
  const items = readLocal(run);
  // Items recorded under a former app or role name read under the current one.
  const renames = store.renames();
  const current = (items: Journal) =>
    renames === undefined ? items : renameJournal(renames, items);
  // After a restart the old journal still says which published entries this clone saw.
  const base = current(git.read(cursor.tip));
  const remote = current(git.read(tip));
  validate(base, repository, app.roles);
  validate(remote, repository, app.roles);
  const invalid: Invalid[] = [];
  const { conflicts, diverged, incoming, merged, resolved } = reconcile(
    base,
    items,
    remote,
    (item) => matchesWorkFile(context, app, item, invalid),
    { held: new Set(cursor.conflicts ?? []), resolve, restarted: newJournal !== null },
  );
  validate(merged, repository, app.roles);
  store.transaction(() => {
    ensure(canonicalJson([...items]) === canonicalJson([...readLocal(run)]), "work-local-changed");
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
  const published = git.publish(merged, tip, previousTip);
  git.pin(published);
  saveCursor(run, { conflicts: diverged, tip: published }, false);
  return {
    conflicts,
    invalid,
    items: readLocal(run).size,
    newJournal,
    repository,
    resolved,
    schema: 1,
    tip: published,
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
