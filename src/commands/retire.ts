// `role retire APP`: remove an app from this root. It removes the app from coordination-kit.json,
// its role keys and `operations` entry from the registry, and records an `app.retired` event in
// the journal. Store history stays; work files, instructions and the checkout are unchanged. The
// operator or a session of the app at `.` may retire, and only an app with nothing in flight.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { channelServerLive, channelStatusPath } from "../adapters/claude/channelStatus.ts";
import { wakeFilePath } from "../adapters/claude/wakeFile.ts";
import { threadLoaded } from "../adapters/codex/rebind.ts";
import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
import { mistralSessionView } from "../adapters/mistral/session.ts";
import { resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { OPERATOR, parseAddress } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { appRoleKeys, type Layout, loadLayout, rootApp } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeDurable, writeJsonDurable } from "../core/files/durable.ts";
import { holdLock } from "../core/files/lock.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import { isRecord } from "../core/validate.ts";
import { type Harness, type Registry, validateRegistry } from "../registry/schema.ts";
import { appKey, checkRetirement, retireRegistry } from "../registry/store.ts";
import { storeClosedItems } from "../status/collect.ts";
import { type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { holdsRole, listHolds, listQuestions } from "../store/decisions/questions.ts";
import { messageRows } from "../store/messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "../store/messages/states.ts";
import { RETIRE_KIND, retireEventKey } from "../store/retirements.ts";
import { openHandoffsFor } from "../store/sessions/handoffs.ts";
import { identifyCaller, OPERATOR_ACTOR, sessionOf } from "../store/sessions/identity.ts";
import {
  type Actor,
  DetailedStoreError,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../store/types.ts";
import { readWorkRecords } from "../store/work-records/work.ts";
import { type App, appCheckout, appGitFailed, defaultBranchRef, listApps } from "../work/apps.ts";
import { Usage } from "./args.ts";
import { storeVerb } from "./store/context.ts";

export const RETIRE_OPTIONS = {} as const;

/** How long the Codex control socket has to answer the liveness probe. */
const PROBE_MS = 5000;

/** One thing that keeps the app from retiring, and the command that settles it. */
export interface Blocker {
  readonly kind:
    | "handoff"
    | "hold"
    | "message"
    | "question"
    | "session"
    | "session-unknown"
    | "work"
    | "work-file";
  readonly id: string;
  readonly settle: string;
}

/**
 * The record of a retirement in progress, written before the configuration: the role keys it
 * removes and the ID its journal event records once. A rerun that finds it finishes the retirement.
 */
interface Marker {
  readonly schema: 1;
  readonly app: string;
  readonly roles: readonly string[];
  readonly id: string;
}

interface Plan {
  readonly app: string;
  readonly roles: readonly string[];
  /** The marker of an interrupted retirement, which this run finishes without checks. */
  readonly marker: Marker | undefined;
  /** True when the configuration still names the app. */
  readonly configured: boolean;
}

function markerPath(layout: Layout, app: string): string {
  return join(layout.varDir, "retire", `${app}.json`);
}

function readMarker(layout: Layout, app: string): Marker | undefined {
  const value = readJsonIfExists(markerPath(layout, app));
  return isRecord(value) &&
    value.schema === 1 &&
    value.app === app &&
    Array.isArray(value.roles) &&
    value.roles.every((role) => typeof role === "string") &&
    isCanonicalUuid(value.id)
    ? (value as unknown as Marker)
    : undefined;
}

/** The registry as written, without the configuration check: it may hold the app's keys. */
function writtenRegistry(layout: Layout): Registry | undefined {
  const value = readJsonIfExists(layout.registryFile);
  return value === undefined ? undefined : validateRegistry(undefined, value);
}

/**
 * What the retirement removes. A configured app retires afresh. An unconfigured app finishes an
 * interrupted retirement when its marker remains, else retires afresh when the registry still holds
 * its keys, as after a hand edit of the configuration. Anything else is `retire-unknown`.
 */
function plan(layout: Layout, registry: Registry | undefined, app: string): Plan {
  const address = parseAddress(app);
  if (address.role !== null) {
    throw new Usage("retire takes an app, not APP/ROLE");
  }
  if (Object.hasOwn(layout.config.apps, app)) {
    if (rootApp(layout) === app) {
      throw new StoreError("retire-root-app");
    }
    return { app, configured: true, marker: undefined, roles: appRoleKeys(layout.config, app) };
  }
  const marker = readMarker(layout, app);
  if (marker !== undefined) {
    return { app, configured: false, marker, roles: marker.roles };
  }
  const roles = Object.keys(registry?.roles ?? {}).filter((key) => appKey(app, key));
  if (roles.length > 0 || Object.hasOwn(registry?.operations ?? {}, app)) {
    return { app, configured: false, marker: undefined, roles: roles.sort() };
  }
  throw new StoreError("retire-unknown");
}

/** Only the operator or a session bound to a role of the app at `.` may retire. */
function authorize(
  context: StoreServiceContext,
  registry: Registry | undefined,
  layout: Layout,
): Actor {
  if (registry === undefined) {
    if (sessionOf(context.env, layout) !== null) {
      throw new StoreError("caller-unbound");
    }
    return OPERATOR_ACTOR;
  }
  const actor = identifyCaller(registry, context.env, layout);
  const root = rootApp(layout);
  if (
    actor.role !== OPERATOR &&
    (root === null || !appRoleKeys(layout.config, root).includes(actor.role!))
  ) {
    throw new ReasonedStoreError(
      "retire-not-authorized",
      root === null ? "run as the operator" : `run as the operator or a session of ${root}`,
    );
  }
  return actor;
}

/** Refuse an app one of whose roles owns another app's bus. */
function refuseBusOwner(registry: Registry | undefined, plan: Plan): void {
  for (const [other, operation] of Object.entries(registry?.operations ?? {})) {
    if (other !== plan.app && plan.roles.includes(operation.busOwner)) {
      throw new ReasonedStoreError("retire-bus-owner", `${operation.busOwner} owns ${other}`);
    }
  }
}

type Liveness = "live" | "stopped" | "unknown";

/** One control connection for every Codex role, or null when the socket does not answer. */
async function codexClient(context: StoreServiceContext): Promise<RpcClient | null> {
  try {
    if (context.ports?.connect !== undefined) {
      return await context.ports.connect();
    }
    const { path } = resolveCodexControlSocket({ env: context.env });
    if (!statSync(path).isSocket()) {
      return null;
    }
    return await connectControl(performance.now() + PROBE_MS, path);
  } catch {
    return null;
  }
}

async function codexLiveness(client: RpcClient | null, thread: string): Promise<Liveness> {
  if (client === null) {
    return "unknown";
  }
  try {
    const loaded = await threadLoaded(client, thread);
    return loaded === null ? "unknown" : loaded ? "live" : "stopped";
  } catch {
    return "unknown";
  }
}

/**
 * Probe each role's session on its effective harness: a Claude channel server that still runs, a
 * live Mistral marker, or a Codex thread loaded in the app server. An unanswered Codex socket
 * leaves the session unknown, never stopped.
 */
async function sessionBlockers(
  context: StoreServiceContext,
  registry: Registry | undefined,
  roles: readonly string[],
): Promise<Blocker[]> {
  const { layout } = context;
  const bound = roles.flatMap((role) => {
    const record = registry?.roles[role];
    if (record === undefined) {
      return [];
    }
    const harness: Harness = record.harness ?? registry!.harness;
    return [{ conversation: record.conversations[harness] ?? null, harness, role }];
  });
  let client: Promise<RpcClient | null> | undefined;
  const probes = bound.map(async ({ conversation, harness, role }): Promise<Liveness> => {
    if (harness === "claude") {
      return channelServerLive(layout, role) ? "live" : "stopped";
    }
    if (conversation === null) {
      return "stopped";
    }
    if (harness === "mistral") {
      return mistralSessionView(layout, role, conversation) === null ? "stopped" : "live";
    }
    client ??= codexClient(context);
    return codexLiveness(await client, conversation);
  });
  try {
    const results = await Promise.all(probes);
    return bound.flatMap(({ role }, index): Blocker[] => {
      switch (results[index]) {
        case "live":
          return [{ id: role, kind: "session", settle: `end the session of ${role}` }];
        case "unknown":
          return [
            {
              id: role,
              kind: "session-unknown",
              settle: "start the Codex app server at CODEX_CONTROL_SOCKET and run this again",
            },
          ];
        default:
          return [];
      }
    });
  } finally {
    (await client)?.close();
  }
}

/** The store state that keeps the app from retiring. */
function storeBlockers(store: Store, plan: Pick<Plan, "app" | "roles">): Blocker[] {
  const { app, roles } = plan;
  const blockers: Blocker[] = [];
  for (const hold of listHolds(store, { states: ["active"] })) {
    const row = { role: hold.role, scope: hold.scope };
    if (
      (hold.role !== null && roles.includes(hold.role)) ||
      roles.some((role) => holdsRole(row, role)) ||
      hold.scope === `app:${app}` ||
      hold.scope.startsWith(`work:${app}:`)
    ) {
      blockers.push({ id: hold.id, kind: "hold", settle: `hold release ${hold.id}` });
    }
  }
  for (const question of listQuestions(store, { roles, states: ["pending"] })) {
    blockers.push({
      id: question.id,
      kind: "question",
      settle: `question answer ${question.id}, or question cancel ${question.id}`,
    });
  }
  const handoffs = new Set(
    roles.flatMap((role) => openHandoffsFor(store, role).map(({ id }) => id)),
  );
  for (const id of handoffs) {
    blockers.push({
      id,
      kind: "handoff",
      settle: `handoff complete ${id}, or handoff cancel ${id}`,
    });
  }
  for (const role of roles) {
    for (const row of messageRows(store, role, OPEN_MESSAGE_STATES)) {
      const id = row.id as string;
      blockers.push({ id, kind: "message", settle: `msg close ${id}` });
    }
  }
  for (const row of store.index.rows("work")) {
    const ref = `${row.repository as string}:${row.id as string}`;
    if (
      row.started_at != null &&
      row.finished_at == null &&
      (row.repository === app || roles.includes(row.owner as string))
    ) {
      blockers.push({
        id: ref,
        kind: "work",
        settle: `work verify ${ref}, or work cancel ${ref}`,
      });
    }
  }
  return blockers;
}

/**
 * The app's work files that are open while the journal closes their items. The journal stays in
 * this root, so the next root would list those items as open. An app without a readable checkout or
 * default branch has no work files to read; a Git failure is `app-git-failed`.
 */
function workFileBlockers(git: GitRunner, store: Store, app: App | undefined): Blocker[] {
  if (app === undefined || (app.checkout === null && app.gitFailed !== true)) {
    return [];
  }
  const checkout = appCheckout(app);
  try {
    const ref = defaultBranchRef(app);
    if (git(checkout, ["for-each-ref", "--format=%(objectname)", ref]).trim() === "") {
      return [];
    }
    return storeClosedItems(git, app, readWorkRecords(store)).map(({ id, milestone }) => ({
      id: `${app.id}:${id}`,
      kind: "work-file",
      settle: `commit status: ${milestone} in the work file of ${app.id}:${id}`,
    }));
  } catch (error) {
    throw appGitFailed(error);
  }
}

function refuseBlockers(app: string, blockers: readonly Blocker[]): void {
  if (blockers.length > 0) {
    throw new DetailedStoreError(
      "retire-blocked",
      reasonLine(blockers.map(({ id, kind }) => `${kind} ${id}`).join("; ")),
      { app, blockers: blockers.map(({ id, kind, settle }) => ({ id, kind, settle })) },
    );
  }
}

/** The raw configuration without the app: keys and order otherwise as written. */
function configWithout(raw: Record<string, unknown>, app: string): Record<string, unknown> {
  const apps = Object.fromEntries(
    Object.entries(raw.apps as Record<string, unknown>).filter(([id]) => id !== app),
  );
  return { ...raw, apps };
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Remove the retired roles' channel status and wake files and their wake locks, derived state the
 * channel server and wakes write again for a configured role, and the per-app directories they
 * leave empty. Returns the files removed.
 */
function removeDerived(layout: Layout, roles: readonly string[]): string[] {
  const removed: string[] = [];
  for (const role of roles) {
    const wake = wakeFilePath(layout, role);
    for (const path of [
      channelStatusPath(layout, role),
      wake,
      `${wake.slice(0, -".json".length)}.lock`,
    ]) {
      if (exists(path)) {
        rmSync(path, { force: true });
        removed.push(path);
      }
      if (role.includes("/")) {
        try {
          rmdirSync(dirname(path));
        } catch {
          // Not empty, or already gone.
        }
      }
    }
  }
  return removed;
}

export interface RetireOutput {
  readonly schema: 1;
  readonly app: string;
  /** The role keys the retirement removed. */
  readonly roles: readonly string[];
  readonly config: string;
  /** The registry revision after the retirement, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The `app.retired` event: its journal key and sequence number. */
  readonly event: { readonly key: string; readonly seq: number };
  /** The derived per-role files removed. */
  readonly removed: readonly string[];
  /** True when this run finished an interrupted retirement. */
  readonly resumed: boolean;
}

/** Apply `role retire APP` under the journal writer and registry locks. */
export async function retireApp(context: StoreServiceContext, app: string): Promise<RetireOutput> {
  const { layout } = context;
  const configBytes = readFileSync(layout.configFile);
  const registry = writtenRegistry(layout);
  const step = plan(layout, registry, app);
  const actor = authorize(context, registry, layout);
  const resumed = step.marker !== undefined;
  if (!resumed) {
    refuseBusOwner(registry, step);
  }
  // The probe precedes the locks; the store blockers are read again inside the transaction.
  const sessions = resumed ? [] : await sessionBlockers(context, registry, step.roles);
  const git = systemGit(context.env);
  const written = await withStore(context, (store) =>
    store.transaction(() => {
      if (!resumed) {
        const target = listApps(git, layout, () => store.renames()).find(({ id }) => id === app);
        refuseBlockers(app, [
          ...sessions,
          ...storeBlockers(store, step),
          ...workFileBlockers(git, store, target),
        ]);
      }
      const marker: Marker = step.marker ?? {
        app,
        id: randomUUID(),
        roles: step.roles,
        schema: 1,
      };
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
        let next: Record<string, unknown> | undefined;
        if (step.configured) {
          next = configWithout(
            JSON.parse(current.toString("utf8")) as Record<string, unknown>,
            app,
          );
          config = validateConfig(next, layout.configFile);
        }
        if (registry !== undefined) {
          checkRetirement({ ...layout, config }, registry, app);
        }
        if (!resumed) {
          mkdirSync(dirname(markerPath(layout, app)), { mode: 0o700, recursive: true });
          writeJsonDurable(markerPath(layout, app), marker);
        }
        if (next !== undefined) {
          writeDurable(layout.configFile, `${JSON.stringify(next, null, 2)}\n`, {
            mode: lstatSync(layout.configFile).mode & 0o777,
          });
        }
        const revised = retireRegistry(
          context.clock,
          { ...layout, config },
          resumed ? undefined : registry?.revision,
          app,
          { held: lock },
        );
        return { marker, registry: revised };
      } finally {
        lock.release();
      }
    }),
  );
  // The journal records the retirement once the files no longer name the app; a rerun finishes an
  // interrupted retirement from its marker.
  const { marker } = written;
  const event = await withStore({ ...context, layout: loadLayout(layout.root) }, (store) =>
    store.transaction(
      () =>
        store.append({
          actor,
          key: retireEventKey(app, marker.id),
          kind: RETIRE_KIND,
          payload: { app, roles: [...marker.roles] },
        }).event,
    ),
  );
  const removed = removeDerived(layout, marker.roles);
  rmSync(markerPath(layout, app), { force: true });
  return {
    app,
    config: resolve(layout.configFile),
    event: { key: event.key, seq: event.seq },
    registry: written.registry === undefined ? null : { revision: written.registry.revision },
    removed,
    resumed,
    roles: marker.roles,
    schema: 1,
  };
}

/** `role retire APP`. */
export const roleRetire: Handler = storeVerb(
  "role retire",
  RETIRE_OPTIONS,
  (context, _values, [app]) => retireApp(context, app!),
  1,
);
