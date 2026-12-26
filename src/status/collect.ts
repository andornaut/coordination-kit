// The `status` report: what waits for the user or a role, the sessions, the work of each project
// and what could not be read. What the launch layer and Delivery Kit show comes in as data.
import { resolveTargetList, splitAddress } from "../core/address.ts";
import type { Problem } from "../core/cli/io.ts";
import { roleAddresses } from "../core/configuration/config.ts";
import { type Layout, rootProject } from "../core/configuration/layout.ts";
import { workspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import type { GitRunner } from "../core/git.ts";
import { readRegistry } from "../registry/store.ts";
import type { QuestionView } from "../store/decisions/questions.ts";
import type { UnreadMessage } from "../store/types.ts";
import { projectOfRole } from "../work/projects.ts";
import { collectInventory } from "./inventory.ts";
import { type ProjectDelivery, type ProjectWork, readProjectWork } from "./projectWork.ts";
import type { StatusSession } from "./sessions.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

const STATUS_SCHEMA = 7;

/** What waits in the store for the roles that a report covers. Null is unknown. */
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
  readonly deliveries: readonly ProjectDelivery[] | null;
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

export interface StatusReport {
  readonly schema: typeof STATUS_SCHEMA;
  readonly root: string;
  /**
   * Each `PROJECT` for the whole project or `PROJECT/ROLE` for one role; empty for every project.
   */
  readonly addresses: readonly string[];
  /**
   * Whether every source was read. If not, a problem whose code ends in `-unavailable` says which.
   */
  readonly complete: boolean;
  /** Whether workspace wakes are paused (`wake pause`). */
  readonly wakes: { readonly paused: boolean };
  readonly store: Attention["store"];
  readonly pendingQuestions: Attention["pendingQuestions"];
  readonly unread: Attention["unread"];
  readonly sessions: readonly StatusSession[];
  /** The roles of the report without a session. */
  readonly rolesWithoutSession: readonly string[];
  readonly runner: Runner;
  readonly work: readonly ProjectWork[];
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

/** The roles that `addresses` select, or every role without one. */
export function selectedRoles(layout: Layout, addresses: readonly string[]): string[] {
  const { config } = layout;
  return addresses.length === 0
    ? roleAddresses(config).sort()
    : resolveTargetList(config.projects, addresses, () => readRegistry(layout).sessions);
}

/**
 * Whether a role that a record names is in the scope of `roles`. A role that is no longer
 * configured belongs to the root project, if there is one, which is in scope with all its roles.
 */
function scopeOf(layout: Layout, roles: readonly string[]): (address: string) => boolean {
  const projects = Object.entries(layout.config.projects).map(([id, entry]) => ({
    id,
    roles: entry.roles,
  }));
  const all = projects.every((project) =>
    project.roles.every((address) => roles.includes(address)),
  );
  return (address) => {
    const id = projectOfRole(projects, address)?.id ?? rootProject(layout);
    const project = projects.find((entry) => entry.id === id);
    return (
      all || roles.includes(address) || project?.roles.every((key) => roles.includes(key)) === true
    );
  };
}

/** The pending questions, unread messages and stale wake servers of `roles`. */
export function readAttention(
  layout: Layout,
  roles: readonly string[],
  storeWork: StoreWorkSnapshot = readStoreWork(layout),
): Attention {
  const { questions, staleServers, state, unread } = storeWork;
  const inScope = scopeOf(layout, roles);
  const read = state.status !== "unavailable";
  return {
    pendingQuestions: read
      ? questions.filter(({ address, state: at }) => at === "pending" && inScope(address))
      : null,
    // A role no longer configured has no wake server to restart.
    staleServers: staleServers.filter(({ address }) => roles.includes(address)),
    store: state,
    unread: read ? unread.filter(({ to }) => inScope(to)) : null,
  };
}

/** The report on the roles that `addresses` select, from the store, Git and `parts`. */
export function collectStatus(
  git: GitRunner,
  layout: Layout,
  addresses: readonly string[],
  parts: StatusParts,
): StatusReport {
  const roles = selectedRoles(layout, addresses);
  const storeWork = readStoreWork(layout);
  const { staleServers, ...attention } = readAttention(layout, roles, storeWork);
  const projects = new Set(roles.map((address) => splitAddress(address).project));
  const inventory = collectInventory(git, layout.root, { projects, storeWork });
  const { unread, work } = readProjectWork(git, inventory, parts.deliveries);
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
          `Reconnect /mcp in the session, or run session restart --session ${session}`,
        subject: session,
      })),
    ...unread.map(({ project, reason }) => ({
      code: "work-unavailable",
      message: `its work could not be read: ${reason}`,
      subject: project,
    })),
  ];
  return {
    ...attention,
    addresses,
    complete: !problems.some(({ code }) => code.endsWith("-unavailable")),
    problems,
    rolesWithoutSession: roles.filter(
      (role) => !parts.sessions.some(({ address }) => address === role),
    ),
    root: layout.root,
    runner: parts.runner,
    schema: STATUS_SCHEMA,
    sessions: parts.sessions,
    wakes: { paused: workspaceWakePaused(layout) },
    warnings: parts.warnings,
    work,
  };
}
