// `crew list` and `wake pause|resume`: read-only crew and session launch facts, and pausing or
// resuming workspace wakes, as JSON for Workspace Kit and operators. Neither needs a session.
// `status` reports whether wakes are paused.
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { type MistralSessionView, mistralSessionView } from "../adapters/mistral/session.ts";
import { ControlSocketPathError, resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { parseAddress, splitRoleKey } from "../core/address.ts";
import { EXIT_OK, type Handler, jsonLine } from "../core/cli/io.ts";
import { roleKeys } from "../core/configuration/config.ts";
import { appInstructions, roleInstructions } from "../core/configuration/instructions.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../core/configuration/workspaceWake.ts";
import { systemGit } from "../core/git.ts";
import { crewSessions, sessionBase } from "../registry/crews.ts";
import {
  claudeLaunchDirectory,
  codexNativeDirectory,
  roleWorkingDirectory,
} from "../registry/roleDirectory.ts";
import type { Harness, Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { listApps } from "../work/apps.ts";
import { fail, parseOptions, usage } from "./args.ts";

export const CREW_LIST_OPTIONS = {} as const;
export const WAKE_OPTIONS = {} as const;

export interface CrewListSession {
  readonly name: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
  readonly joinedAt: string;
  /** The conversations a Claude session was cleared from by /clear, oldest first. */
  readonly clearedFrom: readonly string[];
  /** Proven Codex reset predecessors, oldest first. */
  readonly codexResetFrom: readonly string[];
  readonly mistralSession: MistralSessionView | null;
}

export interface CrewListEntry {
  readonly address: string;
  readonly app: string;
  /** The app's short name. */
  readonly short: string;
  /** The crew's name, or null for an app's only crew. */
  readonly crew: string | null;
  readonly default: boolean;
  /** The base of the crew's session names. */
  readonly base: string;
  /** Where the crew works: its app's directory in the app's primary checkout. */
  readonly cwd: string;
  /** The saved Codex conversation directory used by the client to group conversations. */
  readonly codexNativeCwd: string;
  /** Where a launcher starts a Claude session of the crew, which the Claude app groups it by. */
  readonly claudeLaunchCwd: string;
  /**
   * The declared crew's own instructions file, or null when it is missing or the crew is an app's
   * only one. A session's instructions are its app's followed by this file.
   */
  readonly instructions: string | null;
  /** In joining order: the first is the lead. */
  readonly sessions: readonly CrewListSession[];
}

export interface CrewList {
  readonly schema: 1;
  readonly revision: number;
  readonly root: string;
  readonly stateDir: string;
  readonly codexControlSocket: string;
  readonly apps: readonly {
    readonly app: string;
    /** The app checkout's default branch, derived as `status` and `work` derive it. */
    readonly branch: string;
    readonly path: string | null;
    readonly short: string;
    readonly name: string;
    /** The app instructions file, which applies to every crew of the app, or null when missing. */
    readonly instructions: string | null;
  }[];
  readonly crews: readonly CrewListEntry[];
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

/** Every configured crew with its launch facts and its sessions. */
export function crewList(layout: Layout, registry: Registry, env: NodeJS.ProcessEnv): CrewList {
  const root = realpathSync(layout.root);
  const { apps } = layout.config;
  const git = systemGit(env);
  const branches = new Map(listApps(git, layout).map((app) => [app.id, app.branch]));
  const crews = roleKeys(layout.config)
    .sort()
    .map((key): CrewListEntry => {
      const { app, role } = splitRoleKey(key);
      const entry = apps[app]!;
      return {
        address: key,
        app,
        base: sessionBase(layout.config, key),
        claudeLaunchCwd: claudeLaunchDirectory(root, layout.config, key),
        codexNativeCwd: codexNativeDirectory(root, layout.config, key),
        crew: role,
        cwd: roleWorkingDirectory(root, layout.config, key),
        default: entry.defaultRole === key,
        instructions: roleInstructions(root, layout.config, key),
        sessions: crewSessions(registry, key).map((session, index) => ({
          clearedFrom: session.clearedFrom ?? [],
          codexResetFrom: session.codexResetFrom ?? [],
          conversation: session.conversation,
          harness: session.harness,
          joinedAt: session.joinedAt,
          lead: index === 0,
          mistralSession:
            session.harness === "mistral"
              ? mistralSessionView(layout, key, session.conversation)
              : null,
          name: session.name,
        })),
        short: entry.short,
      };
    });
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
    codexControlSocket: controlSocket(env),
    crews,
    revision: registry.revision,
    root,
    schema: 1,
    // Both directories resolve links the same way, so they agree on one path form. The state
    // directory does not exist before the first write.
    stateDir: existsSync(layout.varDir)
      ? realpathSync(layout.varDir)
      : join(root, relative(layout.root, layout.varDir)),
  };
}

/**
 * The `CREW...` positionals of `crew check`: a malformed address is a usage error, reported before
 * the workspace is read.
 */
export function crewAddresses(args: readonly string[]): string[] {
  const { positionals } = parseOptions(CREW_LIST_OPTIONS, args, args.length);
  for (const address of positionals) {
    parseAddress(address);
  }
  return positionals;
}

/** Report a crew command failure by the one exit-code rule; an unknown app or crew refuses. */
export function crewFailure(command: string, io: Parameters<Handler>[0], error: unknown): number {
  return fail(io, error, (error) => usage(io, command, {}, error));
}

export const crewListCommand: Handler = (io, root, args) => {
  try {
    parseOptions(CREW_LIST_OPTIONS, args);
  } catch (error) {
    return usage(io, "crew list", {}, error);
  }
  try {
    const layout = loadLayout(root);
    io.out(jsonLine(crewList(layout, readRegistry(layout), io.env)));
    return EXIT_OK;
  } catch (error) {
    return crewFailure("crew list", io, error);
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
      return crewFailure(command, io, error);
    }
  };
}

export const wakePause = wakeCommand("wake pause", true);
export const wakeResume = wakeCommand("wake resume", false);
