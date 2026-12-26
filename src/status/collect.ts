// The `status` report: what waits for the user or a crew, the sessions, the work of each app and what
// could not be read. What the launch layer and Delivery Kit show comes in as data.
import { resolveTargetList, splitCrewKey } from "../core/address.ts";
import type { Problem } from "../core/cli/io.ts";
import { crewKeys } from "../core/configuration/config.ts";
import { type Layout, rootApp } from "../core/configuration/layout.ts";
import { workspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import type { GitRunner } from "../core/git.ts";
import type { QuestionView } from "../store/decisions/questions.ts";
import type { UnreadMessage } from "../store/types.ts";
import { appOfCrewKey } from "../work/apps.ts";
import { type AppDelivery, type AppWork, readAppWork } from "./appWork.ts";
import { collectInventory } from "./inventory.ts";
import type { StatusSession } from "./sessions.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

const STATUS_SCHEMA = 6;

/** What waits in the store for the crews that a report covers. Null is unknown. */
export interface Attention {
  readonly store: StoreWorkSnapshot["state"];
  readonly pendingQuestions: readonly QuestionView[] | null;
  readonly unread: readonly UnreadMessage[] | null;
  readonly staleServers: StoreWorkSnapshot["staleServers"];
}

/** What the runner does; the launch layer adds its own fields. */
interface Runner {
  readonly status: "running" | "not running" | "not configured" | "unavailable";
  readonly reason?: string;
}

/** What the commands gather for the report. */
export interface StatusParts {
  readonly sessions: readonly StatusSession[];
  readonly runner: Runner;
  /** Null when Delivery Kit could not say what is deployed. */
  readonly deliveries: readonly AppDelivery[] | null;
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

export interface StatusReport {
  readonly schema: typeof STATUS_SCHEMA;
  readonly root: string;
  /** Each `APP` for the whole app or `APP/CREW` for one crew; empty for every app. */
  readonly addresses: readonly string[];
  /** Whether every source was read. If not, a problem whose code ends in `-unavailable` says which. */
  readonly complete: boolean;
  /** Whether workspace wakes are paused (`wake pause`). */
  readonly wakes: { readonly paused: boolean };
  readonly store: Attention["store"];
  readonly pendingQuestions: Attention["pendingQuestions"];
  readonly unread: Attention["unread"];
  readonly sessions: readonly StatusSession[];
  readonly runner: Runner;
  readonly work: readonly AppWork[];
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

/** The crews that `addresses` select, or every crew without one. */
export function selectedCrews(layout: Layout, addresses: readonly string[]): string[] {
  const { config } = layout;
  return addresses.length === 0
    ? crewKeys(config).sort()
    : resolveTargetList(config.apps, addresses);
}

/**
 * Whether a crew that a record names is in the scope of `crews`. A crew that is no longer configured
 * belongs to the root app, if there is one, which is in scope with all its crews.
 */
function scopeOf(layout: Layout, crews: readonly string[]): (crew: string) => boolean {
  const apps = Object.entries(layout.config.apps).map(([id, entry]) => ({
    crews: entry.crews,
    id,
  }));
  const all = apps.every((app) => app.crews.every((crew) => crews.includes(crew)));
  return (crew) => {
    const id = appOfCrewKey(apps, crew)?.id ?? rootApp(layout);
    const app = apps.find((entry) => entry.id === id);
    return all || crews.includes(crew) || app?.crews.every((key) => crews.includes(key)) === true;
  };
}

/** The pending questions, unread messages and stale wake servers of `crews`. */
export function readAttention(
  layout: Layout,
  crews: readonly string[],
  storeWork: StoreWorkSnapshot = readStoreWork(layout),
): Attention {
  const { questions, staleServers, state, unread } = storeWork;
  const inScope = scopeOf(layout, crews);
  const read = state.status !== "unavailable";
  return {
    pendingQuestions: read
      ? questions.filter(({ crew, state: at }) => at === "pending" && inScope(crew))
      : null,
    // A crew no longer configured has no wake server to restart.
    staleServers: staleServers.filter(({ crew }) => crews.includes(crew)),
    store: state,
    unread: read ? unread.filter(({ to }) => inScope(to)) : null,
  };
}

/** The report on the crews that `addresses` select, from the store, Git and `parts`. */
export function collectStatus(
  git: GitRunner,
  layout: Layout,
  addresses: readonly string[],
  parts: StatusParts,
): StatusReport {
  const crews = selectedCrews(layout, addresses);
  const storeWork = readStoreWork(layout);
  const { staleServers, ...attention } = readAttention(layout, crews, storeWork);
  const apps = new Set(crews.map((crew) => splitCrewKey(crew).app));
  const inventory = collectInventory(git, layout.root, { apps, storeWork });
  const { unread, work } = readAppWork(git, inventory, parts.deliveries);
  const names = new Set(parts.sessions.map(({ name }) => name));
  const problems: Problem[] = [
    ...(attention.store.status === "unavailable"
      ? [
          {
            code: "store-unavailable",
            message: `could not be read: ${attention.store.reason}`,
            subject: "store",
          },
        ]
      : []),
    ...parts.problems,
    ...staleServers
      .filter(({ session }) => names.has(session))
      .map(({ session }) => ({
        code: "wake-server-stale",
        message:
          "its wake server runs a version of the kit that is no longer installed. " +
          `Reconnect /mcp in the session, or run crew restart --session ${session}`,
        subject: session,
      })),
    ...unread.map(({ app, reason }) => ({
      code: "work-unavailable",
      message: `its work could not be read: ${reason}`,
      subject: app,
    })),
  ];
  return {
    ...attention,
    addresses,
    complete: !problems.some(({ code }) => code.endsWith("-unavailable")),
    problems,
    root: layout.root,
    runner: parts.runner,
    schema: STATUS_SCHEMA,
    sessions: parts.sessions,
    wakes: { paused: workspaceWakePaused(layout) },
    warnings: parts.warnings,
    work,
  };
}
