// `app retire APP`: remove an app from this root. It removes the app from coordination-kit.json and
// its crews' sessions from the registry, and records an `app.retired` event in the journal. Store
// history stays; work files, instructions and the checkout are unchanged. The operator or a session
// of the app at `.` may retire, and only an app with nothing in flight.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { sessionWakeFiles } from "../adapters/claude/wakeFile.ts";
import { parseAddress } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { appCrewKeys, type Layout, loadLayout, rootApp } from "../core/configuration/layout.ts";
import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import { isRecord } from "../core/validate.ts";
import type { Registry } from "../registry/schema.ts";
import { appKey, checkRetirement, retireRegistry, writtenRegistry } from "../registry/store.ts";
import { storeClosedItems } from "../status/collect.ts";
import { type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { holdsCrew, listHolds, listQuestions } from "../store/decisions/questions.ts";
import { messageRows } from "../store/messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "../store/messages/states.ts";
import { RETIRE_KIND, retireEventKey } from "../store/retirements.ts";
import { authorizeCaller, callerIn } from "../store/sessions/identity.ts";
import { sessionStates } from "../store/sessions/running.ts";
import { type Actor, DetailedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { readWorkRecords } from "../store/work-records/work.ts";
import { type App, appCheckout, appGitFailed, defaultBranchRef, listApps } from "../work/apps.ts";
import { Usage } from "./args.ts";
import { exists, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { storeVerb } from "./store/context.ts";

export const RETIRE_OPTIONS = {} as const;

/** One thing that keeps the app from retiring, and the command that settles it. */
export interface Blocker {
  readonly kind:
    "hold" | "message" | "question" | "session" | "session-unknown" | "work" | "work-file";
  readonly id: string;
  readonly settle: string;
}

/**
 * The record of a retirement in progress, written before the configuration: the crew keys it
 * removes and the ID its journal event records once. A rerun that finds it finishes the retirement.
 */
interface Marker {
  readonly schema: 1;
  readonly app: string;
  readonly crews: readonly string[];
  /** The names of the app's sessions, whose wake files the retirement removes. */
  readonly sessions: readonly string[];
  readonly id: string;
}

interface Plan {
  readonly app: string;
  readonly crews: readonly string[];
  readonly sessions: readonly string[];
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
    Array.isArray(value.crews) &&
    value.crews.every((crew) => typeof crew === "string") &&
    Array.isArray(value.sessions) &&
    value.sessions.every((name) => typeof name === "string") &&
    isCanonicalUuid(value.id)
    ? (value as unknown as Marker)
    : undefined;
}

/**
 * What the retirement removes. A configured app retires afresh. An unconfigured app finishes an
 * interrupted retirement when its marker remains, else retires afresh when the registry still holds
 * its sessions, as after a hand edit of the configuration. Anything else is `retire-unknown`.
 */
function plan(layout: Layout, registry: Registry | undefined, app: string): Plan {
  const sessions = (registry?.sessions ?? []).filter(({ crew }) => appKey(app, crew));
  const address = parseAddress(app);
  if (address.crew !== null) {
    throw new Usage("retire takes an app, not APP/CREW");
  }
  if (Object.hasOwn(layout.config.apps, app)) {
    if (rootApp(layout) === app) {
      throw new StoreError("retire-root-app");
    }
    return {
      app,
      configured: true,
      crews: appCrewKeys(layout.config, app),
      marker: undefined,
      sessions: sessions.map(({ name }) => name),
    };
  }
  const marker = readMarker(layout, app);
  if (marker !== undefined) {
    return { app, configured: false, crews: marker.crews, marker, sessions: marker.sessions };
  }
  if (sessions.length > 0) {
    const crews = [...new Set(sessions.map(({ crew }) => crew))].sort();
    const names = sessions.map(({ name }) => name);
    return { app, configured: false, crews, marker: undefined, sessions: names };
  }
  throw new StoreError("retire-unknown");
}

/** Only the operator or a session bound to a crew of the app at `.` may retire. */
function authorize(
  context: StoreServiceContext,
  registry: Registry | undefined,
  layout: Layout,
): Actor {
  const actor = callerIn(registry, context.env, layout);
  const root = rootApp(layout);
  authorizeCaller(
    actor,
    (crew) => root !== null && appCrewKeys(layout.config, root).includes(crew),
    "retire-not-authorized",
    root,
  );
  return actor;
}

/**
 * Each of the app's sessions that is known to run, or whose state is unknown because the Codex
 * control socket does not answer.
 */
async function sessionBlockers(
  context: StoreServiceContext,
  registry: Registry | undefined,
  plan: Plan,
): Promise<Blocker[]> {
  const sessions = (registry?.sessions ?? []).filter(({ name }) => plan.sessions.includes(name));
  const states = await sessionStates(context, sessions);
  return sessions.flatMap(({ name }): Blocker[] => {
    switch (states.get(name)) {
      case true:
        return [{ id: name, kind: "session", settle: `end the session ${name}` }];
      case null:
        return [
          {
            id: name,
            kind: "session-unknown",
            settle: "start the Codex app server at CODEX_CONTROL_SOCKET and run this again",
          },
        ];
      default:
        return [];
    }
  });
}

/** The store state that keeps the app from retiring. */
function storeBlockers(store: Store, plan: Pick<Plan, "app" | "crews">): Blocker[] {
  const { app, crews } = plan;
  const blockers: Blocker[] = [];
  for (const hold of listHolds(store, { states: ["active"] })) {
    const row = { crew: hold.crew, scope: hold.scope };
    if (
      (hold.crew !== null && crews.includes(hold.crew)) ||
      crews.some((crew) => holdsCrew(row, crew)) ||
      hold.scope === `app:${app}` ||
      hold.scope.startsWith(`work:${app}:`)
    ) {
      blockers.push({ id: hold.id, kind: "hold", settle: `hold release ${hold.id}` });
    }
  }
  for (const question of listQuestions(store, { crews, states: ["pending"] })) {
    blockers.push({
      id: question.id,
      kind: "question",
      settle: `question answer ${question.id}, or question cancel ${question.id}`,
    });
  }
  for (const crew of crews) {
    for (const row of messageRows(store, crew, OPEN_MESSAGE_STATES)) {
      const id = row.id as string;
      blockers.push({ id, kind: "message", settle: `msg close ${id}` });
    }
  }
  for (const row of store.index.rows("work")) {
    const ref = `${row.repository as string}:${row.id as string}`;
    if (
      row.started_at != null &&
      row.finished_at == null &&
      (row.repository === app || crews.includes(row.owner as string))
    ) {
      blockers.push({
        id: ref,
        kind: "work",
        settle: `work close ${ref}`,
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

/** Remove the retired sessions' wake files. Returns the files removed. */
function removeDerived(layout: Layout, sessions: readonly string[]): string[] {
  const removed = sessions.flatMap((name) => sessionWakeFiles(layout, name)).filter(exists);
  for (const path of removed) {
    rmSync(path, { force: true });
  }
  return removed;
}

export interface RetireOutput {
  readonly schema: 1;
  readonly app: string;
  /** The crew keys the retirement removed. */
  readonly crews: readonly string[];
  readonly config: string;
  /** The registry revision after the retirement, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The `app.retired` event: its journal key and sequence number. */
  readonly event: { readonly key: string; readonly seq: number };
  /** The derived per-crew files removed. */
  readonly removed: readonly string[];
  /** True when this run finished an interrupted retirement. */
  readonly resumed: boolean;
}

/** Apply `app retire APP` under the journal writer and registry locks. */
export async function retireApp(context: StoreServiceContext, app: string): Promise<RetireOutput> {
  const { layout } = context;
  const configBytes = readFileSync(layout.configFile);
  const registry = writtenRegistry(layout);
  const step = plan(layout, registry, app);
  const actor = authorize(context, registry, layout);
  const resumed = step.marker !== undefined;
  // The probe precedes the locks; the store blockers are read again inside the transaction.
  const sessions = resumed ? [] : await sessionBlockers(context, registry, step);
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
        crews: step.crews,
        id: randomUUID(),
        schema: 1,
        sessions: step.sessions,
      };
      return withUnchangedConfig(layout, configBytes, (raw, lock) => {
        const next = step.configured ? configWithout(raw, app) : undefined;
        const config = next === undefined ? layout.config : validateConfig(next, layout.configFile);
        if (registry !== undefined) {
          checkRetirement({ ...layout, config }, registry, app);
        }
        if (!resumed) {
          mkdirSync(dirname(markerPath(layout, app)), { mode: 0o700, recursive: true });
          writeJsonDurable(markerPath(layout, app), marker);
        }
        if (next !== undefined) {
          writeConfig(layout, next);
        }
        const revised = retireRegistry(
          context.clock,
          { ...layout, config },
          resumed ? undefined : registry?.revision,
          app,
          { held: lock },
        );
        return { marker, registry: revised };
      });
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
          payload: { app, crews: [...marker.crews] },
        }).event,
    ),
  );
  const removed = removeDerived(layout, marker.sessions);
  rmSync(markerPath(layout, app), { force: true });
  return {
    app,
    config: resolve(layout.configFile),
    crews: marker.crews,
    event: { key: event.key, seq: event.seq },
    registry: written.registry === undefined ? null : { revision: written.registry.revision },
    removed,
    resumed,
    schema: 1,
  };
}

/** `app retire APP`. */
export const appRetire: Handler = storeVerb(
  "app retire",
  RETIRE_OPTIONS,
  (context, _values, [app]) => retireApp(context, app!),
  1,
);
