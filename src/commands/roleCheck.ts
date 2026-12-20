// `role check [ADDRESS...]`: read-only conversation facts per role, for operators and Workspace
// Kit. It needs no session and sends nothing. Facts that need a process or a terminal pane belong
// to Workspace Kit; this command reports only what the conversation ID answers.
import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { claudeProjectsDir, transcriptPath } from "../adapters/claude/lineage.ts";
import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
import { mistralSessionView } from "../adapters/mistral/session.ts";
import { resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { resolveTargetList } from "../core/address.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, jsonLine, type Problem } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/validate.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import type { Harness, Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { usage } from "./args.ts";
import { roleAddresses, roleFailure } from "./roleList.ts";

export const ROLE_CHECK_OPTIONS = {} as const;

const PROBE_MS = 5000;

/** Why a role fails its check. */
type RoleProblem =
  | "role-unregistered"
  | "role-unbound"
  | "conversation-missing"
  | "conversation-unknown"
  | "codex-socket-unavailable";

const MESSAGES: Readonly<Record<RoleProblem, string>> = {
  "codex-socket-unavailable": "the Codex control socket does not answer",
  "conversation-missing": "its harness has no such conversation",
  "conversation-unknown": "whether its harness has the conversation cannot be read",
  "role-unbound": "the role has no conversation on its harness",
  "role-unregistered": "the registry has no entry for the role",
};

export interface RoleCheckEntry {
  readonly address: string;
  readonly harness: Harness | null;
  readonly conversation: string | null;
  /** The role has a conversation on its effective harness. */
  readonly bound: boolean;
  /** The harness has that conversation: a Claude transcript, or a Codex thread. Null when unknown. */
  readonly exists: boolean | null;
  /** Codex only: the control socket answered. Null for Claude. */
  readonly socket: boolean | null;
}

export interface RoleCheck {
  readonly ok: boolean;
  readonly revision: number;
  readonly roles: readonly RoleCheckEntry[];
  /** One problem per failing role, its address as `subject`. */
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

interface Facts {
  readonly exists: boolean | null;
  readonly socket: boolean | null;
  readonly problem: RoleProblem | null;
}

/** Every registered role, or the configured roles the addresses name. */
function selectedRoles(layout: Layout, registry: Registry, addresses: readonly string[]) {
  return addresses.length === 0
    ? Object.keys(registry.roles).sort()
    : resolveTargetList(layout.config.apps, addresses);
}

function entry(
  role: { address: string; harness: Harness | null; conversation: string | null },
  facts: Facts,
): RoleCheckEntry {
  return {
    address: role.address,
    bound: role.conversation !== null,
    conversation: role.conversation,
    exists: facts.exists,
    harness: role.harness,
    socket: facts.socket,
  };
}

function claudeFacts(env: NodeJS.ProcessEnv, conversation: string) {
  const projects = claudeProjectsDir(env);
  if (projects === null) {
    return { exists: null, problem: "conversation-unknown" as const, socket: null };
  }
  const exists = transcriptPath(projects, conversation) !== null;
  return { exists, problem: exists ? null : ("conversation-missing" as const), socket: null };
}

/** One control connection for every Codex role, or null when the socket does not answer. */
async function codexClient(env: NodeJS.ProcessEnv): Promise<RpcClient | null> {
  try {
    const { path } = resolveCodexControlSocket({ env });
    if (!statSync(path).isSocket()) {
      return null;
    }
    return await connectControl(performance.now() + PROBE_MS, path);
  } catch {
    return null;
  }
}

async function codexFacts(client: RpcClient | null, conversation: string) {
  if (client === null) {
    return { exists: null, problem: "codex-socket-unavailable" as const, socket: false };
  }
  try {
    const result = await client.call("thread/read", {
      includeTurns: false,
      threadId: conversation,
    });
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null;
    const exists = thread?.id === conversation;
    return { exists, problem: exists ? null : ("conversation-missing" as const), socket: true };
  } catch {
    return { exists: null, problem: "conversation-unknown" as const, socket: true };
  }
}

/**
 * Check each selected role: is it bound, does its harness have that conversation and, for Codex,
 * does the control socket answer. The Codex socket is contacted only when a selected bound role is
 * on Codex.
 */
export async function roleCheck(
  env: NodeJS.ProcessEnv,
  layout: Layout,
  registry: Registry,
  addresses: readonly string[],
): Promise<RoleCheck> {
  const roles = selectedRoles(layout, registry, addresses).map((address) => {
    const registered = Object.hasOwn(registry.roles, address);
    return {
      address,
      conversation: registered ? resolveConversation(registry, address) : null,
      harness: registered ? resolveHarness(registry, address) : null,
      registered,
    };
  });
  const codex = roles.some((role) => role.harness === "codex" && role.conversation !== null)
    ? await codexClient(env)
    : null;
  const entries: RoleCheckEntry[] = [];
  const problems: Problem[] = [];
  const add = (role: (typeof roles)[number], facts: Facts) => {
    entries.push(entry(role, facts));
    if (facts.problem !== null) {
      problems.push({
        code: facts.problem,
        message: `${role.address}: ${MESSAGES[facts.problem]}`,
        subject: role.address,
      });
    }
  };
  try {
    for (const role of roles) {
      const { conversation, registered } = role;
      if (!registered || conversation === null) {
        const problem = registered ? "role-unbound" : "role-unregistered";
        add(role, { exists: null, problem, socket: null });
      } else if (role.harness === "codex") {
        // One serial call per role over the shared connection.
        // eslint-disable-next-line no-await-in-loop
        add(role, await codexFacts(codex, conversation));
      } else if (role.harness === "claude") {
        add(role, claudeFacts(env, conversation));
      } else {
        const exists = mistralSessionView(layout, role.address, conversation) !== null;
        add(role, {
          exists: exists ? true : null,
          problem: exists ? null : "conversation-unknown",
          socket: null,
        });
      }
    }
  } finally {
    codex?.close();
  }
  return {
    ok: problems.length === 0,
    problems,
    revision: registry.revision,
    roles: entries,
    warnings: [],
  };
}

/**
 * Exit 0 when every selected role passes, else 1 after the report. An unknown app or role refuses
 * with `address-unknown`; a malformed address is usage.
 */
export const roleCheckCommand: Handler = async (io, root, args) => {
  let positionals: string[];
  try {
    positionals = roleAddresses(args);
  } catch (error) {
    return usage(io, "role check", {}, error);
  }
  let result: RoleCheck;
  try {
    const layout = loadLayout(root);
    result = await roleCheck(io.env, layout, readRegistry(layout), positionals);
  } catch (error) {
    return roleFailure("role check", io, error);
  }
  io.out(jsonLine(result));
  return result.ok ? EXIT_OK : EXIT_INVALID;
};
