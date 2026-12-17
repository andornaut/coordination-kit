// `role list [ADDRESS...]` and `wake status|pause|resume`: read-only role launch facts and the
// workspace wake pause, as JSON for Workspace Kit and operators. Neither needs a session.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import {
  isMalformedAddress,
  parseAddress,
  resolveTargetList,
  splitRoleKey,
} from "../core/address.ts";
import { EXIT_OK, EXIT_USAGE, type Handler } from "../core/cli/io.ts";
import { appLayout, type Layout, loadLayout } from "../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../core/configuration/workspaceWake.ts";
import { resolveHarness } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { fail, parseOptions, usageHint } from "./args.ts";

export const ROLE_LIST_OPTIONS = {} as const;
export const WAKE_OPTIONS = {} as const;

export interface RoleListEntry {
  readonly address: string;
  readonly app: string;
  readonly role: string | null;
  readonly default: boolean;
  readonly harness: string;
  readonly conversations: { readonly claude: string | null; readonly codex: string | null };
  readonly worktree: string;
  readonly cwd: string;
}

export interface RoleList {
  readonly revision: number;
  readonly root: string;
  readonly stateDir: string;
  /** The configured IANA time zone, or null. */
  readonly timezone: string | null;
  readonly codexControlSocket: string | null;
  readonly apps: readonly {
    readonly app: string;
    readonly path: string | null;
    readonly stateDir: string;
  }[];
  readonly roles: readonly RoleListEntry[];
}

/**
 * The directory a role's session runs in: its app's directory for an app with several roles, else
 * the host root, as `role list` reports it.
 */
export function roleCwd(layout: Layout, registry: Registry, role: string): string {
  const root = realpathSync(layout.root);
  const { app, role: name } = splitRoleKey(role);
  const entry = Object.hasOwn(layout.config.apps, app) ? layout.config.apps[app] : undefined;
  return name !== null && entry !== undefined
    ? resolve(root, entry.path)
    : resolve(root, registry.host.root);
}

/** The registered roles selected by `addresses`, or all of them, with their launch facts. */
export function roleList(
  layout: Layout,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  addresses: readonly string[],
): RoleList {
  const root = realpathSync(layout.root);
  const { apps } = layout.config;
  const selected =
    addresses.length === 0
      ? Object.keys(registry.roles)
      : resolveTargetList(apps, addresses).filter((key) => Object.hasOwn(registry.roles, key));
  const roles = [...new Set(selected)].sort().map((key): RoleListEntry => {
    const record = registry.roles[key]!;
    const { app, role } = splitRoleKey(key);
    const entry = Object.hasOwn(apps, app) ? apps[app] : undefined;
    return {
      address: key,
      app,
      conversations: {
        claude: record.conversations.claude ?? null,
        codex: record.conversations.codex ?? null,
      },
      cwd: roleCwd(layout, registry, key),
      default: entry?.defaultRole === key,
      harness: resolveHarness(registry, key),
      role,
      worktree: resolve(root, record.worktree),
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
        path: resolve(root, apps[app]!.path),
        stateDir: resolve(appLayout(layout, app).stateDir),
      })),
    codexControlSocket: codex ? resolveCodexControlSocket({ env }).path : null,
    revision: registry.revision,
    roles,
    root,
    stateDir: resolve(layout.varDir),
    timezone: layout.config.timezone ?? null,
  };
}

export function roleUsage(command: string, error: unknown, io: Parameters<Handler>[0]): number {
  const detail = isMalformedAddress(error) ? `${error.message}\n` : "";
  io.err(
    `coordination-kit: invalid_role_options (${command})\n${detail}${usageHint(command, {}, error)}`,
  );
  return EXIT_USAGE;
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
  return fail(io, error, (error) => roleUsage(command, error, io));
}

export const roleListCommand: Handler = (io, root, args) => {
  let positionals: string[];
  try {
    positionals = roleAddresses(args);
  } catch (error) {
    return roleUsage("role list", error, io);
  }
  try {
    const layout = loadLayout(root);
    const result = roleList(layout, readRegistry(layout), io.env, positionals);
    io.out(`${JSON.stringify(result)}\n`);
    return EXIT_OK;
  } catch (error) {
    return roleFailure("role list", io, error);
  }
};

function wakeCommand(command: string, paused?: boolean): Handler {
  return async (io, root, args) => {
    try {
      parseOptions(WAKE_OPTIONS, args);
    } catch (error) {
      return roleUsage(command, error, io);
    }
    try {
      const layout = loadLayout(root);
      if (paused !== undefined) {
        await setWorkspaceWakePaused(layout, paused);
      }
      io.out(`${JSON.stringify({ paused: workspaceWakePaused(layout) })}\n`);
      return EXIT_OK;
    } catch (error) {
      return roleFailure(command, io, error);
    }
  };
}

export const wakeStatus = wakeCommand("wake status");
export const wakePause = wakeCommand("wake pause", true);
export const wakeResume = wakeCommand("wake resume", false);
