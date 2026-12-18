// A Coordination Kit 20.3.3 CLI port that serves its JSON output from a mutable state.
import { join } from "node:path";

import type { CkPort, ProcessResult } from "../types.ts";

/**
 * A role list entry. Tests may set any field, including invalid values. `short` defaults to the
 * app ID, as in Coordination Kit, and `brief` to null, a role without its own brief.
 */
export interface FixtureRole {
  address: string;
  app: string;
  short: string;
  role: string | null;
  harness: string;
  worktree: string;
  cwd: string;
  brief: string | null;
  conversations: Record<string, string | null>;
  [field: string]: unknown;
}

export function roleEntry(
  address: string,
  fields: Partial<Omit<FixtureRole, "conversations">> & {
    conversations?: Record<string, string | null>;
  } = {},
): FixtureRole {
  return {
    address,
    app: address,
    role: null,
    harness: "codex",
    worktree: "/workspace",
    cwd: "/workspace",
    brief: null,
    ...fields,
    short: String(fields.short ?? fields.app ?? address),
    conversations: { claude: null, codex: null, ...fields.conversations },
  };
}

export interface FixtureState {
  revision?: number;
  roles?: FixtureRole[];
  root?: string;
  stateDir?: string;
  codexControlSocket?: string | null;
  apps?: unknown[];
  /** Each listed app's brief by app ID; an app without an entry has none. */
  appBriefs?: Record<string, string | null>;
  /** Each listed app's default branch by app ID; an app without an entry reports `main`. */
  appBranches?: Record<string, string>;
  questions?: unknown[];
  paused?: boolean;
  /** Findings `check` reports; it exits 1 when there are any. */
  findings?: unknown[];
  /**
   * The store sections `status --store-only` prints; defaults to an available store with nothing
   * recorded.
   */
  coordination?: {
    store?: unknown;
    pendingQuestions?: unknown[];
    activeHolds?: unknown[];
    unread?: unknown[];
  };
  [field: string]: unknown;
}

export type FixturePort = CkPort & {
  calls: { root: string; args: string[] }[];
  state: FixtureState;
};

/**
 * state: {revision, roles: [entries], codexControlSocket?, stateDir?, root?, appBriefs?,
 * appBranches?, questions?: [], paused?: boolean, findings?: [], coordination?}. Like Coordination
 * Kit, the port reports the --root it was given, a state directory beneath it, the remote
 * `origin`, and every app of the listed roles with its ID as its name, its short name, its
 * branch from appBranches, else `main`, and its brief from appBriefs, else null. An app's path is the
 * directory above its first role's `.worktrees/`, else that role's cwd for a named role and the
 * root for a single-role app.
 * Tests mutate state between calls to simulate concurrent writes.
 */
export function coordinationKit(state: FixtureState): FixturePort {
  const calls: { root: string; args: string[] }[] = [];
  const port = (root: string, args: string[]): ProcessResult => {
    calls.push({ root, args });
    const command = args.slice(0, 2).join(" ");
    const listed = state.roles ?? [];
    let reply;
    if (command === "role list") {
      reply = {
        revision: state.revision,
        root: state.root ?? root,
        stateDir: state.stateDir ?? join(root, ".coordination-kit"),
        codexControlSocket: state.codexControlSocket ?? null,
        remote: "origin",
        apps:
          state.apps ??
          [...new Set(listed.map((entry) => entry.app))].map((app) => {
            const first = listed.find((entry) => entry.app === app)!;
            const worktree = first.cwd.indexOf("/.worktrees/");
            const path =
              worktree >= 0 ? first.cwd.slice(0, worktree) : first.role === null ? root : first.cwd;
            const brief = state.appBriefs?.[app] ?? null;
            const branch = state.appBranches?.[app] ?? "main";
            return { app, name: app, path, branch, short: first.short, brief };
          }),
        roles: state.roles,
      };
    } else if (command === "role check") {
      const addresses = args.slice(2);
      const roles = listed
        .filter((entry) => !addresses.length || addresses.includes(entry.address))
        .map((entry) => checkedRole(entry, null));
      const ok = roles.every((role) => role.ok);
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({ ok, revision: state.revision, roles }),
        stderr: "",
      };
    } else if (command === "check") {
      const findings = state.findings ?? [];
      return {
        status: findings.length ? 1 : 0,
        stdout: JSON.stringify({
          apps: [{ app: "fixture", findings }],
          ok: !findings.length,
          schema: 1,
        }),
        stderr: "",
      };
    } else if (args[0] === "status") {
      reply = {
        schema: 3,
        root: state.root ?? root,
        store: { status: "available" },
        filters: { address: null, audit: false, since: null, states: [] },
        storeOnly: true,
        pendingQuestions: [],
        activeHolds: [],
        unread: [],
        ...state.coordination,
      };
    } else if (command === "question list") {
      reply = { schema: 1, questions: state.questions ?? [] };
    } else if (command === "wake status") {
      reply = { paused: Boolean(state.paused) };
    } else if (command === "wake pause" || command === "wake resume") {
      state.paused = command === "wake pause";
      reply = { paused: state.paused };
    } else {
      return { status: 2, stdout: "", stderr: `unknown command ${command}` };
    }
    return { status: 0, stdout: JSON.stringify(reply), stderr: "" };
  };
  return Object.assign(port, { calls, state });
}

/** One `role check` entry; `problem` overrides the binding check. */
export function checkedRole(entry: FixtureRole, problem: string | null) {
  const conversation = entry.conversations[entry.harness] ?? null;
  const failure = problem ?? (conversation === null ? "unbound" : null);
  return {
    address: entry.address,
    harness: entry.harness,
    conversation,
    bound: conversation !== null,
    exists: conversation === null || failure === "socket-unavailable" ? null : failure === null,
    socket: entry.harness === "codex" ? failure !== "socket-unavailable" : null,
    ok: failure === null,
    problem: failure,
  };
}

/** Wrap a Coordination Kit port so that `role check` fails for the given addresses. */
export function failingRoleCheck(ck: CkPort, addresses: string[]): CkPort & { checks: string[][] } {
  const checks: string[][] = [];
  const port: CkPort = (root, args, env) => {
    if (args[0] !== "role" || args[1] !== "check") {
      return ck(root, args, env);
    }
    checks.push(args.slice(2));
    const failing = args.slice(2).filter((address) => addresses.includes(address));
    if (!failing.length) {
      return ck(root, args, env);
    }
    const roles = args
      .slice(2)
      .map((address) =>
        checkedRole(
          roleEntry(address, { harness: "codex", conversations: { codex: address } }),
          failing.includes(address) ? "socket-unavailable" : null,
        ),
      );
    return { status: 1, stdout: JSON.stringify({ ok: false, revision: 1, roles }), stderr: "" };
  };
  return Object.assign(port, { checks });
}

/** Wrap a Coordination Kit port so that `msg send` prints the JSON that send returns. */
export function sendingKit(ck: CkPort, send: (args: string[]) => unknown): CkPort {
  return (root, args, env) =>
    args[0] === "msg" && args[1] === "send"
      ? { status: 0, stdout: JSON.stringify(send(args)), stderr: "" }
      : ck(root, args, env);
}
