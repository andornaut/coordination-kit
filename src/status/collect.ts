// The `status` report: the pending questions, unread messages and stale wake servers an address
// selects, and whether wakes are paused. It reads the store views and the configuration, never Git.
import { resolveTargets, splitCrewKey } from "../core/address.ts";
import { type Layout, loadLayout, rootApp } from "../core/configuration/layout.ts";
import { workspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import type { QuestionView } from "../store/decisions/questions.ts";
import type { UnreadMessage } from "../store/types.ts";
import { type App, appOfCrewKey } from "../work/apps.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

const STATUS_SCHEMA = 5;

/** The error that made the store unavailable, kept out of the JSON report. */
export const statusStoreFailure = Symbol("statusStoreFailure");

/** The `status` report: what needs attention, read from the store and the configuration. */
export interface StatusReport {
  readonly schema: typeof STATUS_SCHEMA;
  readonly root: string;
  readonly store: StoreWorkSnapshot["state"];
  /** Each `APP` for the whole app or `APP/CREW` for one crew; empty for every app. */
  readonly filters: { readonly addresses: readonly string[] };
  readonly pendingQuestions: readonly QuestionView[];
  readonly unread: readonly UnreadMessage[];
  readonly staleServers: StoreWorkSnapshot["staleServers"];
  /** False when a source, such as the store, could not be read and the report is partial. */
  readonly complete: boolean;
  /** Whether workspace wakes are paused (`wake pause`). */
  readonly wakes: { readonly paused: boolean };
  readonly [statusStoreFailure]?: unknown;
}

/**
 * Whether the addresses select a crew: every crew without one, else for each address the one crew
 * `APP/CREW` names in a multi-crew app or the crews of the app. A crew of no app belongs to the
 * root app, if there is one.
 */
function scopeOf(
  layout: Layout,
  apps: readonly Pick<App, "id" | "crews">[],
  addresses: readonly string[],
): (crew: string) => boolean {
  const scopes = addresses.map((address) => addressScope(layout, apps, address));
  return (crew) => scopes.length === 0 || scopes.some((inScope) => inScope(crew));
}

function addressScope(
  layout: Layout,
  apps: readonly Pick<App, "id" | "crews">[],
  address: string,
): (crew: string) => boolean {
  const keys = resolveTargets(layout.config.apps, address);
  const app = apps.find(({ id }) => id === splitCrewKey(keys[0]!).app)!;
  if (!app.crews.every((crew) => keys.includes(crew))) {
    return (crew) => crew === keys[0];
  }
  const rootId = rootApp(layout);
  return (crew) => (appOfCrewKey(apps, crew)?.id ?? rootId) === app.id;
}

/** The pending questions, unread messages and stale wake servers the scope selects. */
function storeViews(
  inScope: (crew: string) => boolean,
  storeWork: StoreWorkSnapshot,
  configured: ReadonlySet<string>,
): Pick<StatusReport, "pendingQuestions" | "staleServers" | "unread"> {
  return {
    pendingQuestions: storeWork.questions.filter(
      ({ crew, state }) => state === "pending" && inScope(crew),
    ),
    // A crew no longer configured has no wake server to restart.
    staleServers: storeWork.staleServers.filter(
      ({ crew }) => configured.has(crew) && inScope(crew),
    ),
    unread: storeWork.unread.filter(({ to }) => inScope(to)),
  };
}

/** The `status` report of the crews `addresses` select, or of every crew without one. */
export function collectStatus(root: string, addresses: readonly string[] = []): StatusReport {
  const layout = loadLayout(root);
  const apps = Object.entries(layout.config.apps)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, entry]) => ({ crews: entry.crews, id }));
  const storeWork = readStoreWork(layout);
  return {
    ...storeViews(
      scopeOf(layout, apps, addresses),
      storeWork,
      new Set(apps.flatMap(({ crews }) => crews)),
    ),
    complete: storeWork.state.status !== "unavailable",
    filters: { addresses },
    root: layout.root,
    schema: STATUS_SCHEMA,
    store: storeWork.state,
    wakes: { paused: workspaceWakePaused(layout) },
    ...(storeWork.failure === undefined ? {} : { [statusStoreFailure]: storeWork.failure }),
  };
}
