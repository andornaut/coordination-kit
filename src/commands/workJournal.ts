// `work compact [APP]` and `work sync [APP]`: the app's work journal, shared on its journal branch
// of the app's checkout. APP defaults to the app holding the working directory, else the only app.
import { join } from "node:path";

import { rootApp } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import { readRegistry, RegistryMissing } from "../registry/store.ts";
import { withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { configRenames } from "../store/renames.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { type App, appAt, appCheckout, appNamed } from "../work/apps.ts";
import type { WorkContext } from "../work/context.ts";
import {
  appendEntries,
  compact,
  conflict,
  type Item,
  type Journal,
  localItems,
  renameJournal,
  validate,
} from "../work/journal.ts";
import { canonicalOwner, readMainWorkFile } from "../work/live.ts";
import { cursorPath, journalBranch, reconcile, transport } from "../work/sync.ts";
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
  appCheckout(app);
  return app;
}

interface Cursor {
  schema: 1;
  repository: string;
  tip: string | null;
  firstPushPending?: true;
  receipts: Record<string, string>;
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
  // The first run starts from an empty cursor: no tip and no receipts.
  const saved = readJsonIfExists(path) as Cursor | undefined;
  const cursor: Cursor = saved ?? { receipts: {}, repository, schema: 1, tip: null };
  ensure(cursor.schema === 1 && cursor.repository === repository, "work-cursor-invalid");
  return cursor;
}

/** The local journal, with each item the cursor holds a receipt for compacted under it. */
function readLocal(run: Run): Journal {
  const { app, context, cursor, store } = run;
  const items = localItems(store, app.id, { rootApp: rootApp(context.layout) });
  for (const [id, receipt] of Object.entries(cursor.receipts)) {
    const item = items.get(id);
    if (!item) {
      conflict(id);
    }
    items.set(id, { ...compact(item), receipt });
  }
  validate(items, app.id, app.roles);
  return items;
}

function saveCursor(
  run: Run,
  items: Journal,
  tip: string | null,
  firstPushPending = run.cursor.firstPushPending === true,
) {
  const repository = run.app.id;
  const receipts = Object.fromEntries(
    [...items].filter(([, item]) => item.receipt).map(([id, item]) => [id, item.receipt]),
  );
  writeJsonDurable(run.path, {
    ...(firstPushPending ? { firstPushPending: true } : {}),
    receipts,
    repository,
    schema: 1,
    tip,
  });
  return { items: items.size, receipts: Object.keys(receipts).length, repository, schema: 1, tip };
}

function compactJournal(run: Run) {
  const items = readLocal(run);
  for (const [id, item] of items) {
    items.set(id, compact(item));
  }
  return saveCursor(run, items, run.cursor.tip);
}

/**
 * Whether a remote journal item may merge: a proposed item's journal is its own record, and a
 * work-file item must match its file on main in owner and status.
 */
function matchesWorkFile(context: WorkContext, app: App, item: Item): boolean {
  if (item.entries.some((entry) => entry.kind.startsWith("project-task."))) {
    return true;
  }
  let file;
  try {
    file = readMainWorkFile(context.git, app, item.id);
  } catch (error) {
    // An unreadable work file matches no journal item: it reconciles as a conflict.
    if (error instanceof StoreError && error.code === "work-file-invalid") {
      return false;
    }
    throw error;
  }
  if (!file) {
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
  const git = transport(
    app.checkout ?? layout.root,
    env,
    layout.config.remote ?? "origin",
    journalBranch(app),
  );
  const items = readLocal(run);
  const tip = git.fetch(cursor.tip);
  // Items recorded under a former app or role name read under the current one.
  const renames = configRenames(layout.config);
  const current = (items: Journal) =>
    renames === undefined ? items : renameJournal(renames, items);
  const base = current(git.read(cursor.tip));
  const remote = current(git.read(tip));
  validate(base, repository, app.roles);
  validate(remote, repository, app.roles);
  const { conflicts, incoming, merged } = reconcile(base, items, remote, (item) =>
    matchesWorkFile(context, app, item),
  );
  validate(merged, repository, app.roles);
  store.transaction(() => {
    ensure(canonicalJson([...items]) === canonicalJson([...readLocal(run)]), "work-local-changed");
    for (const [id, entries] of incoming) {
      appendEntries(store, merged.get(id)!, entries);
    }
  });
  // A failed push still leaves a valid imported prefix. Retain the observed tip for retry.
  const accepted = new Map(items);
  for (const [id, item] of merged) {
    if (!conflicts.includes(id)) {
      accepted.set(id, item);
    }
  }
  if (tip) {
    git.pin(tip);
  }
  saveCursor(run, accepted, tip, tip === null);
  const published = git.publish(merged, tip);
  git.pin(published);
  return { ...saveCursor(run, accepted, published, false), conflicts };
}

function command(action: "compact" | "sync") {
  return journal(
    `work ${action}`,
    {},
    (context, _values, [name]) =>
      withStore(context, (store) => {
        const { layout } = context;
        const app = selectApp(context, name);
        const path = cursorPath(layout.varDir, app.id);
        return withLock(
          join(layout.varDir, "project-tasks.lock"),
          () => {
            const run = { app, context, cursor: readCursor(path, app.id), path, store };
            return action === "compact" ? compactJournal(run) : syncJournal(run);
          },
          { nonBlocking: true },
        );
      }),
    "optional",
    (result) =>
      "conflicts" in result && Array.isArray(result.conflicts) && result.conflicts.length > 0
        ? "problems"
        : undefined,
  );
}
export const workCompact = command("compact");
export const workSync = command("sync");
