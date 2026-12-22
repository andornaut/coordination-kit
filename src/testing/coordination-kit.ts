// A Coordination Kit CLI port that serves its JSON output from a mutable state.
import { join } from "node:path";

import type { CkPort, ProcessResult } from "../types.ts";

/**
 * A role list entry. Tests may set any field, including invalid values. `short` defaults to the
 * app ID, `claudeLaunchCwd` to `cwd`, and `instructions`, the role instructions file, to null, a
 * role without role instructions.
 */
export interface FixtureRole {
  address: string;
  app: string;
  short: string;
  role: string | null;
  harness: string;
  cwd: string;
  claudeLaunchCwd: string;
  instructions: string | null;
  conversations: Record<string, string | null>;
  clearedFrom: string[];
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
    instructions: null,
    clearedFrom: [],
    mistralSession: null,
    ...fields,
    claudeLaunchCwd: String(fields.claudeLaunchCwd ?? fields.cwd ?? "/workspace"),
    short: String(fields.short ?? fields.app ?? address),
    conversations: { claude: null, codex: null, mistral: null, ...fields.conversations },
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
  /** Problems `check` reports; it exits 1 when there are any. */
  problems?: unknown[];
  /** Warnings `check` reports. */
  warnings?: unknown[];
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
  targets?: Record<string, string>;
}

/** `handoff show ID` output as Coordination Kit 23 prints it, with fixed times. */
export function handoffShow(id: string, { roles, state, targets, to }: FixtureHandoff): unknown {
  const from = to === "claude" ? "codex" : "claude";
  const at = "2026-12-18T05:32:30.091Z";
  return {
    schema: 1,
    handoff: {
      from,
      id,
      openedAt: at,
      roles: roles.map((role) => ({
        from,
        hold: `handoff-${id}-${role.replaceAll("/", "-")}`,
        readyAt: null,
        role,
        ...(targets ? { target: targets[role] } : {}),
      })),
      scope: roles,
      state,
      to,
      updatedAt: at,
    },
    holds: [],
  };
}

export type FixturePort = CkPort & {
  calls: { root: string; args: string[] }[];
  state: FixtureState;
};

/**
 * state: {revision, roles: [entries], codexControlSocket?, stateDir?, root?, appInstructions?,
 * questions?: [], paused?: boolean, problems?: [], warnings?: [], coordination?}. Like
 * Coordination Kit, the port reports the --root it was given, a state directory beneath it, and
 * every app of the listed roles with its ID as its name, its first role's cwd as its path, the
 * branch `main`, its short name, and its instructions file from appInstructions, else null.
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
        schema: 1,
        revision: state.revision,
        root: state.root ?? root,
        stateDir: state.stateDir ?? join(root, ".coordination-kit"),
        codexControlSocket: state.codexControlSocket ?? null,
        apps:
          state.apps ??
          [...new Set(listed.map((entry) => entry.app))].map((app) => {
            const first = listed.find((entry) => entry.app === app)!;
            const instructions = state.appInstructions?.[app] ?? null;
            return {
              app,
              name: app,
              path: first.cwd,
              branch: "main",
              short: first.short,
              instructions,
            };
          }),
        roles: state.roles,
      };
    } else if (command === "role check") {
      const addresses = args.slice(2);
      const entries = listed.filter(
        (entry) => !addresses.length || addresses.includes(entry.address),
      );
      return roleCheckReply(state.revision ?? 0, entries, {});
    } else if (command === "check") {
      const problems = state.problems ?? [];
      return {
        status: problems.length ? 1 : 0,
        stdout: JSON.stringify({
          schema: 1,
          apps: [],
          ok: !problems.length,
          problems,
          warnings: state.warnings ?? [],
        }),
        stderr: "",
      };
    } else if (args[0] === "status") {
      const coordination = { store: { status: "available" }, ...state.coordination };
      reply = {
        schema: 3,
        root: state.root ?? root,
        filters: { address: null },
        pendingQuestions: [],
        activeHolds: [],
        unread: [],
        staleChannels: [],
        ...coordination,
        complete: (coordination.store as { status?: unknown }).status !== "unavailable",
        wakes: { paused: Boolean(state.paused) },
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
    } else if (command === "wake pause" || command === "wake resume") {
      state.paused = command === "wake pause";
      reply = { schema: 1, paused: state.paused };
    } else {
      return { status: 2, stdout: "", stderr: `unknown command ${command}` };
    }
    return { status: 0, stdout: JSON.stringify(reply), stderr: "" };
  };
  return Object.assign(port, { calls, state });
}

const ROLE_CHECK_MESSAGES: Record<string, string> = {
  "codex-socket-unavailable": "the Codex control socket does not answer",
  "conversation-missing": "its harness has no such conversation",
  "role-unbound": "the role has no conversation on its harness",
};

/**
 * The `role check` reply for ENTRIES: each role's facts, and a problem for an unbound role or for
 * a role whose code `failures` gives, with Coordination Kit's message.
 */
export function roleCheckReply(
  revision: number,
  entries: FixtureRole[],
  failures: Record<string, string>,
): ProcessResult {
  const roles = [];
  const problems = [];
  for (const entry of entries) {
    const conversation = entry.conversations[entry.harness] ?? null;
    const code = failures[entry.address] ?? (conversation === null ? "role-unbound" : null);
    roles.push({
      address: entry.address,
      harness: entry.harness,
      conversation,
      bound: conversation !== null,
      exists: conversation === null || code === "codex-socket-unavailable" ? null : code === null,
      socket: entry.harness === "codex" ? code !== "codex-socket-unavailable" : null,
    });
    if (code !== null) {
      problems.push({
        code,
        message: `${entry.address}: ${ROLE_CHECK_MESSAGES[code] ?? code}`,
        subject: entry.address,
      });
    }
  }
  const ok = !problems.length;
  return {
    status: ok ? 0 : 1,
    stdout: JSON.stringify({ schema: 1, ok, problems, revision, roles, warnings: [] }),
    stderr: "",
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
    return roleCheckReply(
      1,
      args
        .slice(2)
        .map((address) =>
          roleEntry(address, { harness: "codex", conversations: { codex: address } }),
        ),
      Object.fromEntries(failing.map((address) => [address, "codex-socket-unavailable"])),
    );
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
