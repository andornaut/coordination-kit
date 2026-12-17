// `work compact [APP]` and `work sync [APP]`: the app's work journal, shared on its journal branch
// of the app's checkout. APP defaults to the app holding the working directory, else the only app.
import { join } from "node:path";

import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import { readRegistry, RegistryMissing } from "../registry/store.ts";
import { withStore } from "../store/context.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { configRenames } from "../store/renames.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { type App, appAt, appNamed } from "../work/apps.ts";
import type { WorkContext } from "../work/context.ts";
import {
  appendEntries,
  compact,
  conflict,
  type Journal,
  localItems,
  renameJournal,
  validate,
} from "../work/journal.ts";
import { canonicalOwner, readMainWorkFile } from "../work/live.ts";
import { cursorPath, journalBranch, reconcile, transport } from "../work/sync.ts";
import { verbFamily } from "./args.ts";
import { workContext } from "./work.ts";

const journal = verbFamily("work", (io, root) => {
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
  if (app.reason !== null) {
    throw new StoreError("app-unavailable");
  }
  return app;
}

interface Cursor {
  schema: 1;
  repository: string;
  tip: string | null;
  firstPushPending?: true;
  receipts: Record<string, string>;
}
function command(action: "compact" | "sync") {
  return journal(
    `work ${action}`,
    {},
    (context, _values, [name]) =>
      withStore(context, (store) => {
        const { env, layout } = context;
        const app = selectApp(context, name);
        const repository = app.id;
        const { roles } = app;
        const path = cursorPath(layout.varDir, repository);
        const git = transport(
          app.checkout ?? layout.root,
          env,
          layout.config.remote ?? "origin",
          journalBranch(app),
        );
        return withLock(
          join(layout.varDir, "project-tasks.lock"),
          () => {
            // The first run starts from an empty cursor: no tip and no receipts.
            const saved = readJsonIfExists(path) as Cursor | undefined;
            const cursor: Cursor = saved ?? { receipts: {}, repository, schema: 1, tip: null };
            ensure(cursor.schema === 1 && cursor.repository === repository, "work-cursor-invalid");
            const read = () => {
              const items = localItems(store, repository, {
                legacyTaskApp: context.apps.length === 1 ? repository : null,
              });
              for (const [id, receipt] of Object.entries(cursor.receipts)) {
                const item = items.get(id);
                if (!item) {
                  conflict(id);
                }
                items.set(id, { ...compact(item), receipt });
              }
              validate(items, repository, roles);
              return items;
            };
            const save = (
              items: Journal,
              tip: string | null,
              firstPushPending = cursor.firstPushPending === true,
            ) => {
              const receipts = Object.fromEntries(
                [...items]
                  .filter(([, item]) => item.receipt)
                  .map(([id, item]) => [id, item.receipt]),
              );
              writeJsonDurable(path, {
                ...(firstPushPending ? { firstPushPending: true } : {}),
                receipts,
                repository,
                schema: 1,
                tip,
              });
              return {
                items: items.size,
                receipts: Object.keys(receipts).length,
                repository,
                schema: 1,
                tip,
              };
            };
            const items = read();
            if (action === "compact") {
              for (const [id, item] of items) {
                items.set(id, compact(item));
              }
              return save(items, cursor.tip);
            }
            const tip = git.fetch(cursor.tip);
            // Items recorded under a former app or role name read under the current one.
            const renames = configRenames(layout.config);
            const current = (items: Journal) =>
              renames === undefined ? items : renameJournal(renames, items);
            const base = current(git.read(cursor.tip));
            const remote = current(git.read(tip));
            validate(base, repository, roles);
            validate(remote, repository, roles);
            const { conflicts, incoming, merged } = reconcile(base, items, remote, (item) => {
              // A proposed item's journal is its own record; a work-file item must match its file.
              if (item.entries.some((entry) => entry.kind.startsWith("project-task."))) {
                return true;
              }
              const file = readMainWorkFile(context.git, app, item.id);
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
                  (disposition === "done" &&
                    (file.status === "approved" || file.status === "proposed"))
                );
              }
              return (
                file.status === "approved" || file.status === "proposed" || file.status === "done"
              );
            });
            validate(merged, repository, roles);
            store.transaction(() => {
              ensure(
                canonicalJson([...items]) === canonicalJson([...read()]),
                "work-local-changed",
              );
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
            save(accepted, tip, tip === null);
            const published = git.publish(merged, tip);
            git.pin(published);
            return { ...save(accepted, published, false), conflicts };
          },
          { nonBlocking: true },
        );
      }),
    "optional",
    (result) =>
      "conflicts" in result && Array.isArray(result.conflicts) && result.conflicts.length
        ? new StoreError("work-journal-conflict")
        : undefined,
  );
}
export const workCompact = command("compact");
export const workSync = command("sync");
