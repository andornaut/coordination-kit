// `crew list`: read-only crew and session launch facts. It needs no session.
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { ControlSocketPathError, resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import type { Frontend } from "../adapters/shared/process.ts";
import { liveFrontend } from "../adapters/shared/wakeServer.ts";
import { vibeSessionView } from "../adapters/vibe/session.ts";
import { resolveTargetList, splitCrewKey } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { crewKeys } from "../core/configuration/config.ts";
import { appInstructions, crewInstructions } from "../core/configuration/instructions.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import {
  claudeLaunchDirectory,
  codexNativeDirectory,
  crewWorkingDirectory,
} from "../registry/crewDirectory.ts";
import { crewSessions, sessionBase } from "../registry/crews.ts";
import type { Harness, Registry, SessionRecord } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { listApps } from "../work/apps.ts";
import { HARNESS_OPTIONS, harnessName, text } from "./args.ts";
import { crewListText } from "./crewText.ts";
import { storeVerb } from "./store/context.ts";

interface CrewListSession {
  readonly name: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
  readonly joinedAt: string;
  /** The conversations a Claude session was cleared from by /clear, oldest first. */
  readonly clearedFrom: readonly string[];
  /** Proven Codex reset predecessors, oldest first. */
  readonly codexResetFrom: readonly string[];
  /** The running frontend process of a Vibe or Pi session; null for other harnesses. */
  readonly frontend: Frontend | null;
}

function frontendOf(layout: Layout, crew: string, session: SessionRecord): Frontend | null {
  switch (session.harness) {
    case "vibe":
      return vibeSessionView(layout, crew, session.conversation);
    case "pi":
      return liveFrontend(layout, session.name, session.conversation);
    default:
      return null;
  }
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
  /** The lead first. */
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
    /** The app checkout's default branch, derived as the `work` verbs derive it. */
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

/**
 * Each configured crew, or those `addresses` name, with its launch facts and its sessions. With
 * `harness`, only its sessions and the crews that have one.
 */
export function crewList(
  layout: Layout,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  { addresses, harness }: { addresses: readonly string[]; harness: Harness | undefined },
): CrewList {
  const root = realpathSync(layout.root);
  const { apps } = layout.config;
  const git = systemGit(env);
  const branches = new Map(listApps(git, layout).map((app) => [app.id, app.branch]));
  const keys =
    addresses.length === 0 ? crewKeys(layout.config).sort() : resolveTargetList(apps, addresses);
  const all = keys.map((key): CrewListEntry => {
    const { app, crew } = splitCrewKey(key);
    const entry = apps[app]!;
    return {
      address: key,
      app,
      base: sessionBase(layout.config, key),
      claudeLaunchCwd: claudeLaunchDirectory(root, layout.config, key),
      codexNativeCwd: codexNativeDirectory(root, layout.config, key),
      crew,
      cwd: crewWorkingDirectory(root, layout.config, key),
      default: entry.defaultCrew === key,
      instructions: crewInstructions(root, layout.config, key),
      sessions: crewSessions(registry, key).map((session, index) => ({
        clearedFrom: session.clearedFrom ?? [],
        codexResetFrom: session.codexResetFrom ?? [],
        conversation: session.conversation,
        frontend: frontendOf(layout, key, session),
        harness: session.harness,
        joinedAt: session.joinedAt,
        lead: index === 0,
        name: session.name,
      })),
      short: entry.short,
    };
  });
  const crews =
    harness === undefined
      ? all
      : all
          .map((crew) => ({
            ...crew,
            sessions: crew.sessions.filter((session) => session.harness === harness),
          }))
          .filter(({ sessions }) => sessions.length > 0);
  const listed = new Set(crews.map(({ app }) => app));
  return {
    apps: Object.keys(apps)
      .filter((app) => (addresses.length === 0 && harness === undefined) || listed.has(app))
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

export const crewListCommand: Handler = storeVerb(
  "crew list",
  HARNESS_OPTIONS,
  ({ env, layout }, values, addresses) => {
    const harness = text(values, "harness");
    return crewList(layout, readRegistry(layout), env, {
      addresses,
      harness: harness === undefined ? undefined : harnessName(harness),
    });
  },
  crewListText,
  ["[ADDRESS...]"],
);
