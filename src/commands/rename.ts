// `rename FROM TO`: rename an app (`rename OLD NEW`) or a role of one app (`rename APP/OLD
// APP/NEW`). It edits coordination-kit.json (the app key or role, the coordinator and the
// `renamed` map), renames the registry's role keys and app operations and moves the role's
// handoff checkpoints and the app's state directory. History recorded under the former name reads
// under the new one through `renamed`. The operator or a session of the renamed app may rename.
import { lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { AddressError, OPERATOR, parseAddress, RESERVED_ROLES } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { currentName, validateConfig, type WorkspaceConfig } from "../core/configuration/config.ts";
import { appLayout, type Layout } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeDurable } from "../core/files/durable.ts";
import { holdLock } from "../core/files/lock.ts";
import { isObject } from "../core/validate.ts";
import { type Registry, validateRegistry } from "../registry/schema.ts";
import { renameRegistry, RevisionConflict } from "../registry/store.ts";
import { optionalRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { openHandoffsFor } from "../store/sessions/handoffs.ts";
import { identifyCaller, sessionOf } from "../store/sessions/identity.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { errorMessage, Usage } from "./args.ts";
import { storeVerb } from "./store/context.ts";

export const RENAME_OPTIONS = {} as const;

interface Plan {
  readonly kind: "app" | "role";
  readonly from: string;
  readonly to: string;
  /** The app the rename changes: FROM's app, which TO keeps for a role. */
  readonly app: string;
  /** Each configured role key and its new key. */
  readonly roles: readonly { readonly from: string; readonly to: string }[];
  /** True when the configuration already records the rename and only the rest remains. */
  readonly resumed: boolean;
}

function address(value: string) {
  try {
    return parseAddress(value);
  } catch (error) {
    if (error instanceof AddressError) {
      throw new Usage(errorMessage(error));
    }
    throw error;
  }
}

/** A former name: an entry of `renamed`, or, for an app, the app of one. */
function former(config: WorkspaceConfig, name: string): boolean {
  return Object.keys(config.renamed ?? {}).some(
    (key) => key === name || (!name.includes("/") && key.startsWith(`${name}/`)),
  );
}

/** Check the two names and work out what the rename changes. */
function plan(config: WorkspaceConfig, from: string, to: string): Plan {
  const source = address(from);
  const target = address(to);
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
    // An interrupted rename leaves the configuration naming TO and recording FROM.
    if (configured(to) && currentName(config, from, kind) === to) {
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
  if (configured(to) || former(config, to)) {
    throw new ReasonedStoreError("rename-target-exists", to);
  }
  const rename = (key: string) =>
    kind === "role"
      ? key === from
        ? to
        : key
      : key === from || key.startsWith(`${from}/`)
        ? `${to}${key.slice(from.length)}`
        : key;
  const roles = config.apps[app]!.roles.filter((key) => rename(key) !== key);
  return {
    app,
    from,
    kind,
    resumed: false,
    roles: roles.map((key) => ({ from: key, to: rename(key) })),
    to,
  };
}

/** The raw configuration with the rename applied: keys and order otherwise as written. */
function renamedConfig(raw: Record<string, unknown>, step: Plan): Record<string, unknown> {
  const { from, kind, to } = step;
  const apps = raw.apps as Record<string, unknown>;
  const next: Record<string, unknown> = { ...raw };
  const renameKey = (value: string) =>
    kind === "role"
      ? value === from
        ? to
        : value
      : value === from || value.startsWith(`${from}/`)
        ? `${to}${value.slice(from.length)}`
        : value;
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
  if (typeof raw.coordinator === "string") {
    next.coordinator = renameKey(raw.coordinator);
  }
  const renamed = isObject(raw.renamed) ? (raw.renamed as Record<string, string>) : {};
  next.renamed = {
    ...Object.fromEntries(Object.entries(renamed).map(([key, value]) => [key, renameKey(value)])),
    [from]: to,
  };
  return next;
}

/** The handoff checkpoints and, for an app, its state directory, each with its new path. */
function directoryMoves(layout: Layout, step: Plan) {
  const { from, to } = step;
  const moves = [{ from: join(layout.handoffsDir, from), to: join(layout.handoffsDir, to) }];
  if (step.kind === "app") {
    const apps = dirname(appLayout(layout, step.app).stateDir);
    moves.push({ from: join(apps, from), to: join(apps, to) });
  }
  return moves;
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function formerRegistry(layout: Layout): Registry | undefined {
  const value = readJsonIfExists(layout.registryFile);
  return value === undefined ? undefined : validateRegistry(undefined, value);
}

/** Only the operator or a session bound to a role of the renamed app may rename. */
function authorize(context: StoreServiceContext, registry: Registry | undefined, step: Plan) {
  if (registry === undefined) {
    if (sessionOf(context.env) !== null) {
      throw new StoreError("caller-unbound");
    }
    return;
  }
  const { role } = identifyCaller(registry, context.env);
  const own = step.roles.some((move) => move.from === role || move.to === role);
  if (role !== OPERATOR && !own) {
    throw new ReasonedStoreError(
      "rename-not-authorized",
      `run as the operator or a session of ${step.app}`,
    );
  }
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
  readonly resumed: boolean;
}

/** Apply `rename FROM TO` under the journal writer and registry locks. */
export async function renameIdentity(
  context: StoreServiceContext,
  from: string,
  to: string,
): Promise<RenameOutput> {
  const { layout } = context;
  const step = plan(layout.config, from, to);
  // A resumed rename reads a registry that still holds the former keys.
  const registry = step.resumed ? formerRegistry(layout) : optionalRegistry(context);
  authorize(context, registry, step);
  const configBytes = readFileSync(layout.configFile);
  return withStore(context, (store) =>
    store.transaction(() => {
      if (!step.resumed) {
        refuseHandoffs(store, registry, step);
      }
      const moves = directoryMoves(layout, step).filter(({ from: path }) => exists(path));
      for (const { to: path } of moves) {
        if (exists(path)) {
          throw new ReasonedStoreError("rename-target-exists", path);
        }
      }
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
        const renamedLayout: Layout = { ...layout, config };
        let written;
        try {
          written = renameRegistry(
            context.clock,
            renamedLayout,
            step.resumed ? undefined : registry?.revision,
            {
              app: (name) => currentName(config, name, "app"),
              role: (name) => currentName(config, name),
            },
            { held: lock },
          );
        } catch (error) {
          if (error instanceof RevisionConflict) {
            throw new StoreError("registry-conflict");
          }
          throw error;
        }
        for (const move of moves) {
          mkdirSync(dirname(move.to), { mode: 0o700, recursive: true });
          renameSync(move.from, move.to);
        }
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
        };
      } finally {
        lock.release();
      }
    }),
  );
}

/** `rename FROM TO`. */
export const rename: Handler = storeVerb(
  "rename",
  RENAME_OPTIONS,
  (context, _values, [from, to]) => renameIdentity(context, from!, to!),
  2,
);
