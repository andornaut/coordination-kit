import { join, resolve } from "node:path";

import { coordinatorRoot } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import { localGit, repositoryRoot } from "../core/git.ts";
import { readRegistry } from "../registry/store.ts";
import { withStore } from "../store/context.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { ensure, ReasonedStoreError } from "../store/types.ts";
import {
  appendEntries,
  compact,
  conflict,
  type Journal,
  localItems,
  validate,
} from "../work/journal.ts";
import { legacyTasks } from "../work/legacyTasks.ts";
import { canonicalOwner, openCoordinator, readMainWorkFile, repositoryAt } from "../work/live.ts";
import { cursorPath, prefix, reconcile, transport } from "../work/sync.ts";
import { systemClock, text, verbFamily } from "./args.ts";

export const MIGRATE_OPTIONS = { archive: { type: "string" } } as const;
const journal = verbFamily("work", (io, path) => {
  const git = localGit(io.env);
  const root = repositoryRoot(git, path);
  const coordinator = io.coordinatorRoot ?? coordinatorRoot(io.env) ?? root;
  const layout = loadLayout(coordinator);
  const project = layout.project;
  if (project) {
    try {
      readRegistry(layout);
    } catch {
      throw new ReasonedStoreError("registry-unavailable", "run init in this checkout first");
    }
  }
  const workspace = project ? undefined : openCoordinator(git, coordinator);
  const repo = project
    ? { name: project.project.id, previousName: undefined }
    : repositoryAt(git, workspace!, root);
  ensure(!project || resolve(root) === resolve(layout.root), "project-primary-root-required");
  return { clock: systemClock, cwd: io.cwd, env: io.env, layout, repo, root, workspace };
});

interface Cursor {
  schema: 1;
  repository: string;
  tip: string | null;
  firstPushPending?: true;
  receipts: Record<string, string>;
}
function command(action: "migrate" | "compact" | "sync") {
  return journal(
    `work ${action}`,
    action === "migrate" ? MIGRATE_OPTIONS : {},
    (context, values) =>
      withStore(context, (store) => {
        const { env, layout, repo, root } = context;
        const repository = repo.name;
        const project = layout.project;
        const roles = project?.project.roles;
        const path = cursorPath(layout.varDir, repository);
        const git = transport(root, env, project?.remote ?? "origin");
        return withLock(
          join(layout.varDir, "project-tasks.lock"),
          () => {
            const saved = readJsonIfExists(path) as Cursor | undefined;
            if (!saved && action !== "migrate") {
              throw new ReasonedStoreError(
                "work-migration-required",
                "run work migrate offline first",
              );
            }
            const cursor: Cursor = saved ?? { receipts: {}, repository, schema: 1, tip: null };
            ensure(cursor.schema === 1 && cursor.repository === repository, "work-cursor-invalid");
            const read = () => {
              const items = localItems(store, repository, Boolean(project), repo.previousName);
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
            const archive = text(values, "archive");
            if (archive) {
              ensure(roles, "standalone-project-required");
              const imported = legacyTasks(resolve(context.cwd, archive), repository, roles);
              store.transaction(() => {
                const items = read();
                for (const [id, item] of imported) {
                  const current = items.get(id);
                  if (current) {
                    if (
                      !prefix(item.entries, current.entries) &&
                      canonicalJson(compact(item)) !== canonicalJson(current)
                    ) {
                      conflict(id);
                    }
                  } else {
                    appendEntries(store, item, item.entries);
                  }
                }
                read();
              });
            }
            const items = read();
            if (action === "migrate") {
              return save(items, cursor.tip);
            }
            if (action === "compact") {
              for (const [id, item] of items) {
                items.set(id, compact(item));
              }
              return save(items, cursor.tip);
            }
            const tip = git.fetch(cursor.tip);
            const base = git.read(cursor.tip);
            const remote = git.read(tip);
            validate(base, repository, roles);
            validate(remote, repository, roles);
            const { conflicts, incoming, merged } = reconcile(base, items, remote, (item) => {
              if (!context.workspace || !("roles" in repo)) {
                return true;
              }
              const file = readMainWorkFile(localGit(env), repo, item.id);
              if (!file) {
                return false;
              }
              const owner = canonicalOwner(context.workspace.registry, repo, file);
              const finish = item.entries.find((e) => e.kind === "work.finished");
              const disposition = finish ? (finish.data.status ?? "done") : null;
              if (!owner || !item.entries.every((e) => !e.data.owner || e.data.owner === owner)) {
                return false;
              }
              if (disposition) {
                return (
                  file.status === disposition ||
                  (disposition === "done" && file.status === "approved")
                );
              }
              return file.status === "approved" || file.status === "done";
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
    0,
    (result) =>
      "conflicts" in result && Array.isArray(result.conflicts) && result.conflicts.length ? 1 : 0,
  );
}
export const workMigrate = command("migrate");
export const workCompact = command("compact");
export const workSync = command("sync");
