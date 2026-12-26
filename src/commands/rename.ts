// `app rename OLD NEW` and `crew rename APP/OLD APP/NEW`, and the rename `crew add` applies to the
// only crew of an app. A rename edits coordination-kit.json, records the rename in the store's
// journal, renames the registry's crew keys and the sessions of each crew whose session base
// changes, and rewrites the work files whose `crew` names it. Store history recorded under a former
// name, session names included, reads under the new one. The operator or a session of the app that
// has the crew may rename, while none of the renamed sessions runs.
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { sessionWakeFiles } from "../adapters/shared/wakeFile.ts";
import { parseAddress, RESERVED_CREWS } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig, type WorkspaceConfig } from "../core/configuration/config.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { writeDurable } from "../core/files/durable.ts";
import { sessionBase } from "../registry/crews.ts";
import type { Registry } from "../registry/schema.ts";
import { renameRegistry, writtenRegistry } from "../registry/store.ts";
import { registry as readRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { refusePendingMove } from "../store/moves.ts";
import {
  ownsProjectionRows,
  RENAME_KIND,
  renamedKey,
  renameEventKey,
  type RenameStep,
  type SessionMove,
} from "../store/renames.ts";
import { authorizeCaller, callerIn } from "../store/sessions/identity.ts";
import { reachable, sessionStates } from "../store/sessions/running.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../store/types.ts";
import { renamedOwners } from "../workfiles/owner.ts";
import { Usage } from "./args.ts";
import { withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { renameText } from "./crewText.ts";
import { storeVerb } from "./store/context.ts";

interface Plan extends RenameStep {
  /** The app the rename changes: FROM's app, which TO keeps for a crew. */
  readonly app: string;
  /** Each configured crew key and its new key. */
  readonly crews: readonly { readonly from: string; readonly to: string }[];
  /** True when the configuration already names TO and only the rest remains. */
  readonly resumed: boolean;
  /** True when the sessions of the renamed crews keep their names, so they may run. */
  readonly keepSessions?: boolean;
}

/** One change of names, as `renameNames` applies it. */
interface NameChange {
  /** Check the names against the store and work out what changes. */
  readonly plan: (store: Store) => Plan;
  /** The raw configuration that names the result. */
  readonly config: (raw: Record<string, unknown>, step: Plan) => Record<string, unknown>;
  /** Work files to rewrite besides those whose `crew` names a renamed key. */
  readonly workFiles?: () => ReturnType<typeof renamedOwners>;
  /** Further state to rename under the locks, once the configuration and registry name the result. */
  readonly applied?: () => void;
  /** The command an unauthorized caller's refusal names, when it is not a rename. */
  readonly command?: string;
}

/** A former name: one the journal records, or its app. */
function former(steps: readonly RenameStep[], name: string): boolean {
  return steps.some(
    ({ from: key }) => key === name || (!name.includes("/") && key.startsWith(`${name}/`)),
  );
}

/** Check the two names and work out what the rename changes. */
function plan(config: WorkspaceConfig, store: Store, from: string, to: string): Plan {
  const steps = store.renameSteps();
  const source = parseAddress(from);
  const target = parseAddress(to);
  if ((source.crew === null) !== (target.crew === null)) {
    throw new Usage("rename an app to an app, or APP/CREW to APP/CREW");
  }
  if (from === to) {
    throw new Usage("FROM and TO are the same");
  }
  if (source.crew !== null && source.app !== target.app) {
    throw new Usage("a crew keeps its app; rename the app separately");
  }
  if (RESERVED_CREWS.includes(from) || RESERVED_CREWS.includes(to)) {
    throw new StoreError("name-reserved");
  }
  const kind = source.crew === null ? "app" : "crew";
  const app = source.app;
  const configured = (name: string) =>
    kind === "app" ? Object.hasOwn(config.apps, name) : config.apps[app]?.crews.includes(name);
  if (!configured(from)) {
    // An interrupted rename leaves the configuration naming TO; FROM is renamed to nothing else.
    const elsewhere = steps.some((step) => step.from === from && step.to !== to);
    if (configured(to) && !elsewhere) {
      const crews =
        kind === "app"
          ? config.apps[to]!.crews.map((key) => ({
              from: `${from}${key.slice(to.length)}`,
              to: key,
            }))
          : [{ from, to }];
      return { app: kind === "app" ? to : app, crews, from, kind, resumed: true, to };
    }
    throw new ReasonedStoreError(`${kind}-unknown`, from);
  }
  // History under a name stays its own: an app or crew removed from the configuration keeps it.
  if (configured(to) || former(steps, to) || ownsProjectionRows(store.index, kind, to)) {
    throw new ReasonedStoreError("name-taken", to);
  }
  const crews = config.apps[app]!.crews.filter(
    (key) => renamedKey({ from, kind, to }, key) !== key,
  );
  return {
    app,
    crews: crews.map((key) => ({ from: key, to: renamedKey({ from, kind, to }, key) })),
    from,
    kind,
    resumed: false,
    to,
  };
}

/**
 * The sessions the rename gives new names: each session of a renamed crew whose name is the crew's
 * former base or `BASE-HARNESS`, under the new base with the same ending. A resumed rename may find
 * either name in the registry.
 */
function sessionMoves(
  config: WorkspaceConfig,
  registry: Registry | undefined,
  step: Plan,
): SessionMove[] {
  if (step.keepSessions === true) {
    return [];
  }
  // A rename keeps the app's `short`, which a crew's base uses in an app with several crews.
  const entry = config.apps[step.kind === "app" && !step.resumed ? step.from : step.app];
  const app = (key: string) => parseAddress(key).app;
  const base = (key: string) => sessionBase({ apps: { [app(key)]: entry! } }, key);
  return step.crews.flatMap((move) => {
    const [from, to] = [base(move.from), base(move.to)];
    if (from === to) {
      return [];
    }
    return (registry?.sessions ?? []).flatMap(({ crew, harness, name }) => {
      if (crew !== move.from && crew !== move.to) {
        return [];
      }
      const ending = [from, to]
        .map((prefix) => (name.startsWith(prefix) ? name.slice(prefix.length) : undefined))
        .find((rest) => rest === "" || rest === `-${harness}`);
      return ending === undefined ? [] : [{ from: `${from}${ending}`, to: `${to}${ending}` }];
    });
  });
}

/**
 * Refuse a rename whose new session name another crew's session has (`session-name-taken`), or
 * while a renamed session runs or may run (`session-running`).
 */
async function checkSessions(
  context: StoreServiceContext,
  registry: Registry | undefined,
  step: Plan,
  moves: readonly SessionMove[],
): Promise<void> {
  const crews = new Set(step.crews.flatMap(({ from, to }) => [from, to]));
  const sessions = (registry?.sessions ?? []).filter(({ crew }) => crews.has(crew));
  const others = new Set(
    (registry?.sessions ?? []).filter(({ crew }) => !crews.has(crew)).map(({ name }) => name),
  );
  const taken = moves.find(({ to }) => others.has(to));
  if (taken !== undefined) {
    throw new ReasonedStoreError("session-name-taken", taken.to);
  }
  const named = new Set(moves.flatMap(({ from, to }) => [from, to]));
  const states = await sessionStates(
    context,
    sessions.filter(({ name }) => named.has(name)),
  );
  // Only a session known to run, or whose state is unknown, refuses; one assumed to run does not.
  const busy = [...states].filter(([, state]) => reachable(state)).map(([name]) => name);
  if (busy.length > 0) {
    throw new ReasonedStoreError("session-running", busy.join(", "));
  }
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
    const [app, crew] = [from.slice(0, from.indexOf("/")), from.slice(from.indexOf("/") + 1)];
    const newCrew = to.slice(to.indexOf("/") + 1);
    const entry = { ...(apps[app] as Record<string, unknown>) };
    entry.crews = (entry.crews as string[]).map((name) => (name === crew ? newCrew : name));
    if (entry.defaultCrew === crew) {
      entry.defaultCrew = newCrew;
    }
    next.apps = { ...apps, [app]: entry };
  }
  return next;
}

/** Every app directory once, for the work files whose owner a rename changes. */
function ownerEdits(layout: Layout, rename: (key: string) => string) {
  const roots = new Set(
    Object.values(layout.config.apps).map((entry) => resolve(layout.root, entry.path)),
  );
  return [...roots].flatMap((root) => renamedOwners(root, rename));
}

/** Write each rewritten work file, keeping its mode. */
function writeOwnerEdits(edits: ReturnType<typeof ownerEdits>): void {
  for (const { path, text } of edits) {
    writeDurable(path, text, { mode: lstatSync(path).mode & 0o777 });
  }
}

/** Record the rename in the journal once; a repeated rename finds it recorded. */
function recordRename(store: Store, actor: Actor, step: RenameStep): void {
  const sessions = step.sessions ?? [];
  store.append({
    actor,
    key: renameEventKey(step),
    kind: RENAME_KIND,
    payload: {
      from: step.from,
      kind: step.kind,
      ...(sessions.length === 0
        ? {}
        : { sessions: sessions.map(({ from, to }) => ({ from, to })) }),
      to: step.to,
    },
  });
}

/**
 * Only the operator or a session of the app that has the crew may rename, for an app and a crew
 * alike: a session of the app under its former or its new name.
 */
export function authorize(
  context: StoreServiceContext,
  registry: Registry | undefined,
  app: string,
  crews: readonly string[],
  command?: string,
): Actor {
  const actor = callerIn(registry, context.env, context.layout);
  const apps = new Set(crews.map((key) => parseAddress(key).app));
  authorizeCaller(actor, (crew) => apps.has(parseAddress(crew).app), app, command);
  return actor;
}

export interface RenameOutput {
  readonly schema: 1;
  readonly kind: "app" | "crew";
  readonly from: string;
  readonly to: string;
  readonly crews: readonly { readonly from: string; readonly to: string }[];
  /** The sessions renamed with their crew's base. */
  readonly sessions: readonly SessionMove[];
  readonly config: string;
  /** The registry revision after the rename, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The work files whose `crew` the rename rewrote. */
  readonly workFiles: readonly {
    readonly path: string;
    readonly from: string;
    readonly to: string;
  }[];
  readonly resumed: boolean;
}

/** Apply a change of names under the journal writer and registry locks. */
export async function renameNames(
  context: StoreServiceContext,
  change: NameChange,
): Promise<RenameOutput> {
  const { layout } = context;
  const configBytes = readFileSync(layout.configFile);
  let recorded: { readonly actor: Actor; readonly step: RenameStep } | undefined;
  const output = await withStore(context, async (store) => {
    refusePendingMove(layout, store);
    const planned = change.plan(store);
    const { from, to } = planned;
    // A resumed rename reads a registry that may still hold the former keys.
    const registry = planned.resumed
      ? writtenRegistry(layout)
      : existsSync(layout.registryFile)
        ? readRegistry(context)
        : undefined;
    const actor = authorize(
      context,
      registry,
      planned.app,
      planned.crews.flatMap((move) => [move.from, move.to]),
      change.command,
    );
    const sessions = sessionMoves(layout.config, registry, planned);
    await checkSessions(context, registry, planned, sessions);
    const step = { ...planned, sessions };
    recorded = { actor, step };
    return store.transaction(() => {
      const edits = [
        ...ownerEdits(layout, (key) => renamedKey(step, key)),
        ...(change.workFiles?.() ?? []),
      ];
      return withUnchangedConfig(layout, configBytes, (raw, lock) => {
        let config = layout.config;
        if (!step.resumed) {
          const next = change.config(raw, step);
          config = validateConfig(next, layout.configFile);
          writeConfig(layout, next);
        }
        const written = renameRegistry(
          context.clock,
          { ...layout, config },
          step.resumed ? undefined : registry?.revision,
          {
            crew: (name) => renamedKey(step, name),
            session: (name) => sessions.find(({ from: former }) => former === name)?.to ?? name,
          },
          { held: lock },
        );
        writeOwnerEdits(edits);
        change.applied?.();
        for (const { from: name } of sessions) {
          for (const path of sessionWakeFiles(layout, name)) {
            rmSync(path, { force: true });
          }
        }
        return {
          config: resolve(layout.configFile),
          crews: step.crews,
          from,
          kind: step.kind,
          registry: written === undefined ? null : { revision: written.revision },
          resumed: step.resumed,
          schema: 1 as const,
          sessions,
          to,
          workFiles: edits.map(({ from: owner, path, to: renamed }) => ({
            from: owner,
            path,
            to: renamed,
          })),
        };
      });
    });
  });
  // The journal records the rename once the files name TO, from a store that reads them; a rerun
  // finishes an interrupted rename.
  await withStore({ ...context, layout: loadLayout(layout.root) }, (store) =>
    store.transaction(() => recordRename(store, recorded!.actor, recorded!.step)),
  );
  return output;
}

function renameIdentity(context: StoreServiceContext, from: string, to: string) {
  return renameNames(context, {
    config: renamedConfig,
    plan: (store) => plan(context.layout.config, store, from, to),
  });
}

/** `app rename OLD NEW`: rename an app. */
export const appRename: Handler = storeVerb(
  "app rename",
  {},
  (context, _values, [from, to]) => {
    if (from!.includes("/") || to!.includes("/")) {
      throw new Usage("app rename takes app IDs; rename a crew with crew rename APP/OLD APP/NEW");
    }
    return renameIdentity(context, from!, to!);
  },
  renameText,
  ["APP", "NEW"],
);

/** `crew rename APP/OLD APP/NEW`: rename one crew of an app. */
export const crewRename: Handler = storeVerb(
  "crew rename",
  {},
  (context, _values, [from, to]) => {
    if (!from!.includes("/") || !to!.includes("/")) {
      throw new Usage("crew rename takes APP/OLD APP/NEW; rename an app with app rename");
    }
    return renameIdentity(context, from!, to!);
  },
  renameText,
  ["APP/OLD", "APP/NEW"],
);
