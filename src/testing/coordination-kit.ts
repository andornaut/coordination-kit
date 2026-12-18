// A Coordination Kit 20.4.0 CLI port that serves its JSON output from a mutable state.
import { join } from "node:path";

import type { CkPort, ProcessResult } from "../types.ts";

/**
 * A role list entry. Tests may set any field, including invalid values. `short` defaults to the
 * app ID, as in Coordination Kit, and `brief`, Coordination Kit 20.x's field for the role
 * instructions file, to null, a role without role instructions.
 */
export interface FixtureRole {
  address: string;
  app: string;
  short: string;
  role: string | null;
  harness: string;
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
  /** Each listed app's instructions file by app ID; an app without an entry has none. */
  appInstructions?: Record<string, string | null>;
  questions?: unknown[];
  /** Each handoff `handoff show ID` prints, by ID; another ID is refused as handoff-missing. */
  handoffs?: Record<string, FixtureHandoff>;
  paused?: boolean;
  /** Findings `check` reports; it exits 1 when there are any. */
  findings?: unknown[];
  /**
   * The store sections `status` prints; defaults to an available store with nothing
   * recorded.
   */
  coordination?: {
    store?: unknown;
    pendingQuestions?: unknown[];
    activeHolds?: unknown[];
    unread?: unknown[];
    staleChannels?: unknown[];
  };
  [field: string]: unknown;
}

export interface FixtureHandoff {
  state: string;
  to: string;
  roles: string[];
}

/** `handoff show ID` output as Coordination Kit 20.5.0 prints it, with fixed times. */
export function handoffShow(id: string, { roles, state, to }: FixtureHandoff): unknown {
  const from = to === "claude" ? "codex" : "claude";
  const at = "2026-12-18T05:32:30.091Z";
  return {
    handoff: {
      from,
      id,
      openedAt: at,
      roles: roles.map((role) => ({
        from,
        hold: `handoff-${id}-${role.replaceAll("/", "-")}`,
        readyAt: null,
        role,
      })),
      scope: roles,
      state,
      to,
      updatedAt: at,
    },
    holds: [],
    schema: 1,
  };
}

export type FixturePort = CkPort & {
  calls: { root: string; args: string[] }[];
  state: FixtureState;
};

/**
 * state: {revision, roles: [entries], codexControlSocket?, stateDir?, root?, appInstructions?,
 * questions?: [], paused?: boolean, findings?: [], coordination?}. Like Coordination Kit, the port
 * reports the --root it was given, a state directory beneath it, the remote `origin`, and every
 * app of the listed roles with its ID as its name, its first role's cwd as its path, the branch
 * `main`, its short name, and as `brief` its instructions file from appInstructions, else null.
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
            const brief = state.appInstructions?.[app] ?? null;
            return { app, name: app, path: first.cwd, branch: "main", short: first.short, brief };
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
        filters: { address: null },
        pendingQuestions: [],
        activeHolds: [],
        unread: [],
        staleChannels: [],
        ...state.coordination,
      };
    } else if (command === "handoff show") {
      const id = args[2] ?? "";
      const handoff = state.handoffs?.[id];
      if (!handoff) {
        return { status: 3, stdout: "", stderr: '{"error":"handoff-missing"}\n' };
      }
      reply = handoffShow(id, handoff);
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
