// `work sync [APP]`: the app's work journal, shared on its journal branch of the app's checkout.
// APP defaults to the app holding the working directory, else the only app.
import { join } from "node:path";

import { rootApp } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import { readRegistry, RegistryMissing } from "../registry/store.ts";
import { withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { type App, appAt, appCheckout, appNamed, appRemote } from "../work/apps.ts";
import type { WorkContext } from "../work/context.ts";
import {
  appendEntries,
  entryKey,
  type Item,
  type Journal,
  localItems,
  renameJournal,
  validate,
} from "../work/journal.ts";
import { canonicalOwner, readMainWorkFile } from "../work/live.ts";
import { cursorPath, journalBranch, reconcile, transport } from "../work/sync.ts";
import { workFileFieldFindings } from "../workfiles/check.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
import { verbFamily } from "./args.ts";
import { workContext } from "./work.ts";

const journal = verbFamily((io, root) => {
  const context = workContext(io, root);
  try {
    readRegistry(context.layout);
  } catch (error) {
    if (error instanceof RegistryMissing) {
      throw new ReasonedStoreError("registry-missing", "run init in this checkout first");
    }
    throw error;
  }
  return context;
});

function selectApp(context: WorkContext, name: string | undefined): App {
  const app =
    name === undefined
      ? (appAt(context.git, context.apps, context.cwd) ??
        (context.apps.length === 1 ? context.apps[0] : undefined))
      : appNamed(context.apps, name);
  if (app === undefined) {
    throw new StoreError("work-app-required");
  }
  if (context.layout.config.apps[app.id]?.workSync !== true) {
    throw new ReasonedStoreError(
      "work-sync-disabled",
      `app ${app.id} does not enable work sync; set apps.${app.id}.workSync to true in ` +
        "coordination-kit.json",
    );
  }
  appCheckout(app);
  return app;
}

/**
 * A published item this clone adopted over its own diverged entries: the local item reads as
 * `item` followed by the local entries after the first `length`.
 */
interface Adopted {
  length: number;
  item: Item;
}

interface Cursor {
  schema: 1;
  repository: string;
  tip: string | null;
  firstPushPending?: true;
  adopted?: Record<string, Adopted>;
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

/** The local journal: the store's items, each adopted one read over its published form. */
function readLocal(run: Run, adopted: Record<string, Adopted>): Journal {
  const { app } = run;
  const items = storeItems(run);
  for (const [id, { item, length }] of Object.entries(adopted)) {
    const local = items.get(id);
    if (local !== undefined) {
      items.set(id, { ...item, entries: [...item.entries, ...local.entries.slice(length)] });
    }
  }
  validate(items, app.id, app.roles);
  return items;
}

function saveCursor(
  run: Run,
  cursor: Pick<Cursor, "adopted" | "tip">,
  firstPushPending = run.cursor.firstPushPending === true,
) {
  const adopted = cursor.adopted ?? {};
  writeJsonDurable(run.path, {
    ...(Object.keys(adopted).length > 0 ? { adopted } : {}),
    ...(firstPushPending ? { firstPushPending: true } : {}),
    repository: run.app.id,
    schema: 1,
    tip: cursor.tip,
  });
}

/**
 * Adopt the published form of each diverged item: import the published entries the store lacks,
 * skipping a start or close it already records, and read the item as published from then on.
 */
function adopt(
  run: Run,
  remote: Journal,
  ids: readonly string[],
  adopted: Record<string, Adopted>,
) {
  const { store } = run;
  for (const id of ids) {
    const item = remote.get(id)!;
    const missing = item.entries.filter(
      (entry) => store.eventByKey(entryKey(item, entry)) === undefined,
    );
    appendEntries(store, item, missing);
  }
  const items = storeItems(run);
  for (const id of ids) {
    adopted[id] = { item: remote.get(id)!, length: items.get(id)?.entries.length ?? 0 };
  }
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

function syncJournal(run: Run) {
  const { app, context, cursor, store } = run;
  const { env, layout } = context;
  const repository = app.id;
  const git = transport(app.checkout ?? layout.root, env, appRemote(app), journalBranch(app));
  const { restart, tip } = git.fetch(cursor.tip);
  // A branch deleted or renamed after this clone last saw it starts a fresh journal, and a journal
  // another clone restarted from that tip replaces it: both reconcile from an empty base.
  const previousTip = restart ?? (cursor.tip !== null && tip === null ? cursor.tip : null);
  const newJournal = previousTip === null ? null : { previousTip };
  const baseTip = newJournal === null ? cursor.tip : null;
  const adopted = { ...cursor.adopted };
  const items = readLocal(run, adopted);
  // Items recorded under a former app or role name read under the current one.
  const renames = store.renames();
  const current = (items: Journal) =>
    renames === undefined ? items : renameJournal(renames, items);
  const base = current(git.read(baseTip));
  const remote = current(git.read(tip));
  validate(base, repository, app.roles);
  validate(remote, repository, app.roles);
  const invalid: Invalid[] = [];
  const { conflicts, diverged, incoming, merged } = reconcile(base, items, remote, (item) =>
    matchesWorkFile(context, app, item, invalid),
  );
  validate(merged, repository, app.roles);
  store.transaction(() => {
    ensure(
      canonicalJson([...items]) === canonicalJson([...readLocal(run, adopted)]),
      "work-local-changed",
    );
    for (const [id, entries] of incoming) {
      appendEntries(store, merged.get(id)!, entries);
    }
    adopt(run, remote, diverged, adopted);
  });
  if (tip) {
    git.pin(tip);
  }
  saveCursor(run, { adopted, tip }, tip === null);
  const published = git.publish(merged, tip, previousTip);
  git.pin(published);
  saveCursor(run, { adopted, tip: published }, false);
  return {
    adopted: diverged,
    conflicts,
    invalid,
    items: readLocal(run, adopted).size,
    newJournal,
    repository,
    schema: 1,
    tip: published,
  };
}

export const workSync = journal(
  "work sync",
  {},
  (context, _values, [name]) =>
    withStore(context, (store) => {
      const { layout } = context;
      const app = selectApp(context, name);
      const path = cursorPath(layout.varDir, app.id);
      return withLock(
        join(layout.varDir, "work-sync.lock"),
        () => syncJournal({ app, context, cursor: readCursor(path, app.id), path, store }),
        { nonBlocking: true },
      );
    }),
  "optional",
  (result) =>
    [result.adopted, result.conflicts, result.invalid].some((list) => list.length > 0)
      ? "problems"
      : undefined,
);
