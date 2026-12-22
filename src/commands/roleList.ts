// `role list [ADDRESS...]` and `wake pause|resume`: read-only role launch facts, and pausing or
// resuming workspace wakes, as JSON for Workspace Kit and operators. Neither needs a session.
// `status` reports whether wakes are paused.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { type MistralSessionView, mistralSessionView } from "../adapters/mistral/session.ts";
import { ControlSocketPathError, resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { parseAddress, resolveTargetList, splitRoleKey } from "../core/address.ts";
import { EXIT_OK, type Handler, jsonLine } from "../core/cli/io.ts";
import { appInstructions, roleInstructions } from "../core/configuration/instructions.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../core/configuration/workspaceWake.ts";
import { systemGit } from "../core/git.ts";
import { resolveHarness, UnknownRole } from "../registry/resolve.ts";
import {
  claudeLaunchDirectory,
  codexNativeDirectory,
  roleWorkingDirectory,
} from "../registry/roleDirectory.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { listApps } from "../work/apps.ts";
import { fail, parseOptions, usage } from "./args.ts";

export const ROLE_LIST_OPTIONS = {} as const;
export const WAKE_OPTIONS = {} as const;

export interface RoleListEntry {
  readonly address: string;
  readonly app: string;
  /** The app's short name. */
  readonly short: string;
  readonly role: string | null;
  readonly default: boolean;
  readonly harness: string;
  readonly conversations: {
    readonly claude: string | null;
    readonly codex: string | null;
    readonly mistral: string | null;
  };
  /** The conversations the Claude binding was cleared from by /clear, oldest first. */
  readonly clearedFrom: readonly string[];
  /** Proven Codex reset predecessors, oldest first. */
  readonly codexResetFrom: readonly string[];
  readonly mistralSession: MistralSessionView | null;
  /** Where the role works: its app's directory in the app's primary checkout. */
  readonly cwd: string;
  /** The saved Codex conversation directory used by the client to group conversations. */
  readonly codexNativeCwd: string;
  /** Where a launcher starts the role's Claude session, which the Claude app groups it by. */
  readonly claudeLaunchCwd: string;
  /**
   * The declared role's own instructions file, or null when it is missing or the role is an app's
   * implicit one. A session's instructions are its app's followed by this file.
   */
  readonly instructions: string | null;
}

export interface RoleList {
  readonly revision: number;
  readonly root: string;
  readonly stateDir: string;
  readonly codexControlSocket: string | null;
  readonly apps: readonly {
    readonly app: string;
    /** The app checkout's default branch, derived as `status` and `work` derive it. */
    readonly branch: string;
    readonly path: string | null;
    readonly short: string;
    readonly name: string;
    /** The app instructions file, which applies to every role of the app, or null when missing. */
    readonly instructions: string | null;
  }[];
  readonly roles: readonly RoleListEntry[];
}

/** The Codex control socket path; an invalid setting refuses `codex-control-socket-invalid`. */
function controlSocket(env: NodeJS.ProcessEnv): string {
  try {
    return resolveCodexControlSocket({ env }).path;
  } catch (error) {
    if (error instanceof ControlSocketPathError) {
      throw new ReasonedStoreError("codex-control-socket-invalid", error.message);
    }
    throw error;
  }
}

/**
 * The registered roles selected by `addresses`, or all of them, with their launch facts. An address
 * none of whose roles is registered refuses `role-unregistered`.
 */
export function roleList(
  layout: Layout,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  addresses: readonly string[],
): RoleList {
  const root = realpathSync(layout.root);
  const { apps } = layout.config;
  const git = systemGit(env);
  const registered = (key: string) => Object.hasOwn(registry.roles, key);
  for (const address of addresses) {
    // An address none of whose configured roles is registered names no session to launch.
    if (!resolveTargetList(apps, [address]).some(registered)) {
      throw new UnknownRole(address);
    }
  }
  const selected =
    addresses.length === 0
      ? Object.keys(registry.roles)
      : resolveTargetList(apps, addresses).filter(registered);
  const branches = new Map(listApps(git, layout).map((app) => [app.id, app.branch]));
  const roles = [...new Set(selected)].sort().map((key): RoleListEntry => {
    const record = registry.roles[key]!;
    const { app, role } = splitRoleKey(key);
    const entry = Object.hasOwn(apps, app) ? apps[app] : undefined;
    return {
      address: key,
      app,
      claudeLaunchCwd: claudeLaunchDirectory(root, layout.config, key),
      clearedFrom: record.clearedFrom ?? [],
      codexNativeCwd: codexNativeDirectory(root, layout.config, key),
      codexResetFrom: record.codexResetFrom ?? [],
      conversations: {
        claude: record.conversations.claude ?? null,
        codex: record.conversations.codex ?? null,
        mistral: record.conversations.mistral ?? null,
      },
      cwd: roleWorkingDirectory(root, layout.config, key),
      default: entry?.defaultRole === key,
      harness: resolveHarness(registry, key),
      instructions: roleInstructions(root, layout.config, key),
      mistralSession:
        record.conversations.mistral == null
          ? null
          : mistralSessionView(layout, key, record.conversations.mistral),
      role,
      short: entry?.short ?? app,
    };
  });
  const codex = Object.keys(registry.roles).some(
    (key) =>
      resolveHarness(registry, key) === "codex" || registry.roles[key]!.conversations.codex != null,
  );
  return {
    apps: Object.keys(apps)
      .sort()
      .map((app) => ({
        app,
        branch: branches.get(app)!,
        instructions: appInstructions(root, layout.config, app),
        name: apps[app]!.name,
        path: resolve(root, apps[app]!.path),
        short: apps[app]!.short,
      })),
    codexControlSocket: codex ? controlSocket(env) : null,
    revision: registry.revision,
    roles,
    root,
    // Both directories resolve links the same way, so they agree on one path form.
    stateDir: realpathSync(layout.varDir),
  };
}

/**
 * The `ADDRESS...` positionals of `role list` and `role check`: a malformed address is a usage
 * error, reported before the workspace is read.
 */
export function roleAddresses(args: readonly string[]): string[] {
  const { positionals } = parseOptions(ROLE_LIST_OPTIONS, args, args.length);
  for (const address of positionals) {
    parseAddress(address);
  }
  return positionals;
}

/** Report a role command failure by the one exit-code rule; an unknown app or role refuses. */
export function roleFailure(command: string, io: Parameters<Handler>[0], error: unknown): number {
  return fail(io, error, (error) => usage(io, command, {}, error));
}

export const roleListCommand: Handler = (io, root, args) => {
  let positionals: string[];
  try {
    positionals = roleAddresses(args);
  } catch (error) {
    return usage(io, "role list", {}, error);
  }
  try {
    const layout = loadLayout(root);
    const result = roleList(layout, readRegistry(layout), io.env, positionals);
    io.out(jsonLine(result));
    return EXIT_OK;
  } catch (error) {
    return roleFailure("role list", io, error);
  }
};

function wakeCommand(command: string, paused: boolean): Handler {
  return async (io, root, args) => {
    try {
      parseOptions(WAKE_OPTIONS, args);
    } catch (error) {
      return usage(io, command, {}, error);
    }
    try {
      const layout = loadLayout(root);
      await setWorkspaceWakePaused(layout, paused);
      io.out(jsonLine({ paused: workspaceWakePaused(layout) }));
      return EXIT_OK;
    } catch (error) {
      return roleFailure(command, io, error);
    }
  };
}

export const wakePause = wakeCommand("wake pause", true);
export const wakeResume = wakeCommand("wake resume", false);
