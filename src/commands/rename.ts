// `rename FROM TO`: rename an app (`rename OLD NEW`) or a role of one app (`rename APP/OLD
// APP/NEW`). It edits coordination-kit.json, records the rename in the store's journal, renames
// the registry's role keys and app operations, moves the role's handoff checkpoints and rewrites
// the work files whose `owner` names it. Store history recorded under the former name reads under
// the new one. The operator or a session of the renamed app may rename.
import { lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { OPERATOR, parseAddress, RESERVED_ROLES } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import type { Clock } from "../core/clock.ts";
import { validateConfig, type WorkspaceConfig } from "../core/configuration/config.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeDurable } from "../core/files/durable.ts";
import { holdLock, type LockHandle } from "../core/files/lock.ts";
import { isObject } from "../core/validate.ts";
import { type Registry, validateRegistry } from "../registry/schema.ts";
import { renameRegistry } from "../registry/store.ts";
import { optionalRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { RENAME_KIND, renamedKey, renameEventKey, type RenameStep } from "../store/renames.ts";
import { openHandoffsFor } from "../store/sessions/handoffs.ts";
import { identifyCaller, OPERATOR_ACTOR, sessionOf } from "../store/sessions/identity.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../store/types.ts";
import { renamedOwners } from "../workfiles/owner.ts";
import { Usage } from "./args.ts";
import { storeVerb } from "./store/context.ts";

export const RENAME_OPTIONS = {} as const;

interface Plan extends RenameStep {
  /** The app the rename changes: FROM's app, which TO keeps for a role. */
  readonly app: string;
  /** Each configured role key and its new key. */
  readonly roles: readonly { readonly from: string; readonly to: string }[];
  /** True when the configuration already names TO and only the rest remains. */
  readonly resumed: boolean;
}

/** A former name: one the journal or the configuration's `renamed` records, or its app. */
function former(config: WorkspaceConfig, steps: readonly RenameStep[], name: string): boolean {
  return [...Object.keys(config.renamed ?? {}), ...steps.map((step) => step.from)].some(
    (key) => key === name || (!name.includes("/") && key.startsWith(`${name}/`)),
  );
}

/** Check the two names and work out what the rename changes. */
function plan(
  config: WorkspaceConfig,
  steps: readonly RenameStep[],
  from: string,
  to: string,
): Plan {
  const source = parseAddress(from);
  const target = parseAddress(to);
  if ((source.role === null) !== (target.role === null)) {
    throw new Usage("rename an app to an app, or APP/ROLE to APP/ROLE");
  }
  if (from === to) {
    throw new Usage("FROM and TO are the same");
  }
  if (source.role !== null && source.app !== target.app) {
    throw new Usage("a role keeps its app; rename the app separately");
  }
  if (RESERVED_ROLES.includes(from) || RESERVED_ROLES.includes(to)) {
    throw new StoreError("rename-reserved");
  }
  const kind = source.role === null ? "app" : "role";
  const app = source.app;
  const configured = (name: string) =>
    kind === "app" ? Object.hasOwn(config.apps, name) : config.apps[app]?.roles.includes(name);
  if (!configured(from)) {
    // An interrupted rename leaves the configuration naming TO; FROM is renamed to nothing else.
    const legacy = config.renamed ?? {};
    const elsewhere =
      steps.some((step) => step.from === from && step.to !== to) ||
      (Object.hasOwn(legacy, from) && legacy[from] !== to);
    if (configured(to) && !elsewhere) {
      const roles =
        kind === "app"
          ? config.apps[to]!.roles.map((key) => ({
              from: `${from}${key.slice(to.length)}`,
              to: key,
            }))
          : [{ from, to }];
      return { app: kind === "app" ? to : app, from, kind, resumed: true, roles, to };
    }
    throw new StoreError("rename-unknown");
  }
  if (configured(to) || former(config, steps, to)) {
    throw new ReasonedStoreError("rename-target-exists", to);
  }
  const roles = config.apps[app]!.roles.filter(
    (key) => renamedKey({ from, kind, to }, key) !== key,
  );
  return {
    app,
    from,
    kind,
    resumed: false,
    roles: roles.map((key) => ({ from: key, to: renamedKey({ from, kind, to }, key) })),
    to,
  };
}

/** The raw configuration with the rename applied: keys and order otherwise as written. */
function renamedConfig(raw: Record<string, unknown>, step: RenameStep): Record<string, unknown> {
  const { from, kind, to } = step;
  const apps = raw.apps as Record<string, unknown>;
  const next: Record<string, unknown> = { ...raw };
  if (kind === "app") {
    next.apps = Object.fromEntries(
      Object.entries(apps).map(([id, entry]) => [id === from ? to : id, entry]),
    );
  } else {
    const [app, role] = [from.slice(0, from.indexOf("/")), from.slice(from.indexOf("/") + 1)];
    const newRole = to.slice(to.indexOf("/") + 1);
    const entry = { ...(apps[app] as Record<string, unknown>) };
    entry.roles = (entry.roles as string[]).map((name) => (name === role ? newRole : name));
    if (entry.defaultRole === role) {
      entry.defaultRole = newRole;
    }
    next.apps = { ...apps, [app]: entry };
  }
  // CLEANUP (added 2026-12-18): Coordination Kit 21 refuses `renamed`; until `migrate` removes
  // it, an entry that names the renamed identity follows it.
  if (isObject(raw.renamed)) {
    next.renamed = Object.fromEntries(
      Object.entries(raw.renamed as Record<string, string>).map(([key, value]) => [
        key,
        renamedKey(step, value),
      ]),
    );
  }
  return next;
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** The handoff checkpoint directory of a renamed app or role, when it still has its old path. */
export function handoffMove(layout: Layout, step: RenameStep) {
  const move = { from: join(layout.handoffsDir, step.from), to: join(layout.handoffsDir, step.to) };
  if (!exists(move.from)) {
    return [];
  }
  if (exists(move.to)) {
    throw new ReasonedStoreError("rename-target-exists", move.to);
  }
  return [move];
}

/** Every app directory once, for the work files whose owner a rename changes. */
export function ownerEdits(layout: Layout, rename: (key: string) => string) {
  const roots = new Set(
    Object.values(layout.config.apps).map((entry) => resolve(layout.root, entry.path)),
  );
  return [...roots].flatMap((root) => renamedOwners(root, rename));
}

/** Write each rewritten work file, keeping its mode. */
export function writeOwnerEdits(edits: ReturnType<typeof ownerEdits>): void {
  for (const { path, text } of edits) {
    writeDurable(path, text, { mode: lstatSync(path).mode & 0o777 });
  }
}

/** Record the rename in the journal once; a repeated rename finds it recorded. */
export function recordRename(store: Store, actor: Actor, step: RenameStep): void {
  store.append({
    actor,
    key: renameEventKey(step),
    kind: RENAME_KIND,
    payload: { from: step.from, kind: step.kind, to: step.to },
  });
}

/** Rename the registry's keys for one step under the held registry lock. */
export function renameRegistryKeys(
  clock: Clock,
  layout: Layout,
  revision: number | undefined,
  step: RenameStep,
  lock: LockHandle,
) {
  return renameRegistry(
    clock,
    layout,
    revision,
    {
      app: (name) => (step.kind === "app" && name === step.from ? step.to : name),
      role: (name) => renamedKey(step, name),
    },
    { held: lock },
  );
}

function formerRegistry(layout: Layout): Registry | undefined {
  const value = readJsonIfExists(layout.registryFile);
  return value === undefined ? undefined : validateRegistry(undefined, value);
}

/** Only the operator or a session bound to a role of the renamed app may rename. */
function authorize(
  context: StoreServiceContext,
  registry: Registry | undefined,
  step: Plan,
): Actor {
  if (registry === undefined) {
    if (sessionOf(context.env) !== null) {
      throw new StoreError("caller-unbound");
    }
    return OPERATOR_ACTOR;
  }
  const actor = identifyCaller(registry, context.env);
  const own = step.roles.some((move) => move.from === actor.role || move.to === actor.role);
  if (actor.role !== OPERATOR && !own) {
    throw new ReasonedStoreError(
      "rename-not-authorized",
      `run as the operator or a session of ${step.app}`,
    );
  }
  return actor;
}

/** Refuse a role in an open handoff or a registry transfer that has not finished. */
function refuseHandoffs(store: Store, registry: Registry | undefined, step: Plan) {
  for (const { from } of step.roles) {
    const transfer = registry?.transfers.some(
      (entry) => entry.roles.includes(from) && entry.phase !== "active-confirmed",
    );
    if (openHandoffsFor(store, from).length > 0 || transfer === true) {
      throw new ReasonedStoreError("rename-handoff-open", from);
    }
  }
}

export interface RenameOutput {
  readonly schema: 1;
  readonly kind: "app" | "role";
  readonly from: string;
  readonly to: string;
  readonly roles: readonly { readonly from: string; readonly to: string }[];
  readonly config: string;
  /** The registry revision after the rename, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  readonly moved: readonly { readonly from: string; readonly to: string }[];
  /** The work files whose `owner` the rename rewrote. */
  readonly workFiles: readonly {
    readonly path: string;
    readonly from: string;
    readonly to: string;
  }[];
  readonly resumed: boolean;
}

/** Apply `rename FROM TO` under the journal writer and registry locks. */
export async function renameIdentity(
  context: StoreServiceContext,
  from: string,
  to: string,
): Promise<RenameOutput> {
  const { layout } = context;
  const configBytes = readFileSync(layout.configFile);
  let recorded: { readonly actor: Actor; readonly step: RenameStep } | undefined;
  const output = await withStore(context, (store) => {
    const step = plan(layout.config, store.renameSteps(), from, to);
    // A resumed rename reads a registry that may still hold the former keys.
    const registry = step.resumed ? formerRegistry(layout) : optionalRegistry(context);
    const actor = authorize(context, registry, step);
    recorded = { actor, step };
    return store.transaction(() => {
      if (!step.resumed) {
        refuseHandoffs(store, registry, step);
      }
      const moves = handoffMove(layout, step);
      const edits = ownerEdits(layout, (key) => renamedKey(step, key));
      if (!exists(layout.varDir)) {
        mkdirSync(layout.varDir, { mode: 0o700 });
      }
      const lock = holdLock(layout.registryLock, { timeoutSeconds: 30 });
      try {
        const current = readFileSync(layout.configFile);
        if (!current.equals(configBytes)) {
          throw new StoreError("config-conflict");
        }
        let config = layout.config;
        if (!step.resumed) {
          const raw = JSON.parse(current.toString("utf8")) as Record<string, unknown>;
          const next = renamedConfig(raw, step);
          config = validateConfig(next, layout.configFile);
          writeDurable(layout.configFile, `${JSON.stringify(next, null, 2)}\n`, {
            mode: lstatSync(layout.configFile).mode & 0o777,
          });
        }
        const written = renameRegistryKeys(
          context.clock,
          { ...layout, config },
          step.resumed ? undefined : registry?.revision,
          step,
          lock,
        );
        for (const move of moves) {
          mkdirSync(dirname(move.to), { mode: 0o700, recursive: true });
          renameSync(move.from, move.to);
        }
        writeOwnerEdits(edits);
        return {
          config: resolve(layout.configFile),
          from,
          kind: step.kind,
          moved: moves,
          registry: written === undefined ? null : { revision: written.revision },
          resumed: step.resumed,
          roles: step.roles,
          schema: 1 as const,
          to,
          workFiles: edits.map(({ from: owner, path, to: renamed }) => ({
            from: owner,
            path,
            to: renamed,
          })),
        };
      } finally {
        lock.release();
      }
    });
  });
  // The journal records the rename once the files name TO, from a store that reads them; a rerun
  // finishes an interrupted rename.
  await withStore({ ...context, layout: loadLayout(layout.root) }, (store) =>
    store.transaction(() => recordRename(store, recorded!.actor, recorded!.step)),
  );
  return output;
}

/** `rename FROM TO`. */
export const rename: Handler = storeVerb(
  "rename",
  RENAME_OPTIONS,
  (context, _values, [from, to]) => renameIdentity(context, from!, to!),
  2,
);
