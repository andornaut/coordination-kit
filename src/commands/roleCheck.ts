// `role check [ADDRESS...]`: read-only conversation facts per role, for operators and Workspace
// Kit. It needs no session and sends nothing. Facts that need a process or a terminal pane belong
// to Workspace Kit; this command reports only what the conversation ID and the role's derived
// worktree answer.
import { existsSync, realpathSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { claudeProjectsDir, transcriptPath } from "../adapters/claude/lineage.ts";
import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
import { resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { resolveTargetList } from "../core/address.ts";
import { EXIT_INVALID, EXIT_OK, type Handler } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { systemGit } from "../core/git.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import type { Harness, Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { roleDirectories } from "../registry/worktree.ts";
import { usage } from "./args.ts";
import { roleAddresses, roleFailure } from "./roleList.ts";

export const ROLE_CHECK_OPTIONS = {} as const;

const PROBE_MS = 5000;

/** Why a role fails its check, or null when every check passes. */
type RoleProblem =
  | "unregistered"
  | "unbound"
  | "conversation-missing"
  | "conversation-unknown"
  | "socket-unavailable"
  | "worktree-missing";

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
  readonly ok: boolean;
  readonly problem: RoleProblem | null;
}

export interface RoleCheck {
  readonly ok: boolean;
  readonly revision: number;
  readonly roles: readonly RoleCheckEntry[];
}

/** Every registered role, or the configured roles the addresses name. */
function selectedRoles(layout: Layout, registry: Registry, addresses: readonly string[]) {
  return addresses.length === 0
    ? Object.keys(registry.roles).sort()
    : resolveTargetList(layout.config.apps, addresses);
}

function entry(
  role: { address: string; harness: Harness | null; conversation: string | null },
  facts: { exists: boolean | null; socket: boolean | null; problem: RoleProblem | null },
): RoleCheckEntry {
  return {
    ...role,
    bound: role.conversation !== null,
    exists: facts.exists,
    ok: facts.problem === null,
    problem: facts.problem,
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
    return { exists: null, problem: "socket-unavailable" as const, socket: false };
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

/** A passing role's facts, failed with `worktree-missing` when the role's `cwd` does not exist. */
function withWorktree(
  cwd: () => string,
  facts: { exists: boolean | null; socket: boolean | null; problem: RoleProblem | null },
) {
  return facts.problem === null && !existsSync(cwd())
    ? { ...facts, problem: "worktree-missing" as const }
    : facts;
}

/**
 * Check each selected role: is it bound, does its harness have that conversation, for Codex, does
 * the control socket answer, and does its derived worktree exist. The Codex socket is contacted
 * only when a selected bound role is on Codex.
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
  const cwd = (address: string) => () =>
    roleDirectories(systemGit(env), realpathSync(layout.root), layout.config, address).cwd;
  try {
    for (const { registered, ...role } of roles) {
      const { conversation } = role;
      if (!registered || conversation === null) {
        const problem = registered ? "unbound" : "unregistered";
        entries.push(entry(role, { exists: null, problem, socket: null }));
      } else if (role.harness === "codex") {
        // One serial call per role over the shared connection.
        // eslint-disable-next-line no-await-in-loop
        const facts = await codexFacts(codex, conversation);
        entries.push(entry(role, withWorktree(cwd(role.address), facts)));
      } else {
        entries.push(entry(role, withWorktree(cwd(role.address), claudeFacts(env, conversation))));
      }
    }
  } finally {
    codex?.close();
  }
  return { ok: entries.every((item) => item.ok), revision: registry.revision, roles: entries };
}

/**
 * Exit 0 when every selected role passes, else 1 after the report. An unknown app or role refuses
 * with `unknown-address`; a malformed address is usage.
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
  io.out(`${JSON.stringify(result)}\n`);
  return result.ok ? EXIT_OK : EXIT_INVALID;
};
