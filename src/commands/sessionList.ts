// `session list`: read-only role and session launch facts. It needs no session.
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { ControlSocketPathError, resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import type { Frontend } from "../adapters/shared/process.ts";
import { liveFrontend } from "../adapters/shared/wakeServer.ts";
import { vibeSessionView } from "../adapters/vibe/session.ts";
import { resolveTargetList, splitAddress } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { roleAddresses } from "../core/configuration/config.ts";
import { projectInstructions, roleInstructions } from "../core/configuration/instructions.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import {
  claudeLaunchDirectory,
  codexNativeDirectory,
  workingDirectory,
} from "../registry/roleDirectory.ts";
import type { Harness, Registry, SessionRecord } from "../registry/schema.ts";
import { sessionBase, sessionsAt } from "../registry/sessions.ts";
import { readRegistry } from "../registry/store.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { listProjects, projectCheckout } from "../work/projects.ts";
import { HARNESS_OPTIONS, harnessName, text } from "./args.ts";
import { sessionListText } from "./sessionText.ts";
import { storeVerb } from "./store/context.ts";

interface ListedSession {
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

function frontendOf(layout: Layout, address: string, session: SessionRecord): Frontend | null {
  switch (session.harness) {
    case "vibe":
      return vibeSessionView(layout, address, session.conversation);
    case "pi":
      return liveFrontend(layout, session.name, session.conversation);
    default:
      return null;
  }
}

export interface RoleEntry {
  readonly address: string;
  readonly project: string;
  /** The project's short name. */
  readonly short: string;
  /** The role's name, or null for a project's only role. */
  readonly role: string | null;
  readonly default: boolean;
  /** The base of the role's session names. */
  readonly base: string;
  /** Where the role works: its project's directory in the project's primary checkout. */
  readonly cwd: string;
  /** The saved Codex conversation directory used by the client to group conversations. */
  readonly codexNativeCwd: string;
  /** Where a launcher starts a Claude session of the role, which the Claude app groups it by. */
  readonly claudeLaunchCwd: string;
  /**
   * The declared role's own instructions file, or null when it is missing or the role is a
   * project's only one. A session's instructions are its project's followed by this file.
   */
  readonly instructions: string | null;
  /** The lead first. */
  readonly sessions: readonly ListedSession[];
}

export interface SessionList {
  readonly schema: 2;
  readonly revision: number;
  readonly root: string;
  readonly stateDir: string;
  readonly codexControlSocket: string;
  readonly projects: readonly {
    readonly project: string;
    /** The project checkout's default branch, derived as the `work` verbs derive it. */
    readonly branch: string;
    readonly path: string | null;
    readonly short: string;
    readonly name: string;
    /**
     * The project instructions file, which applies to every role of the project, or null when
     * missing.
     */
    readonly instructions: string | null;
  }[];
  readonly roles: readonly RoleEntry[];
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
 * Each configured role, or those `addresses` name, with its launch facts and its sessions. With
 * `harness`, only its sessions and the roles that have one. Internal callers that discard `branch`
 * may set `resolveBranches: false` to report `main` without reading Git.
 */
export function sessionList(
  layout: Layout,
  registry: Registry,
  env: NodeJS.ProcessEnv,
  {
    addresses,
    harness,
    resolveBranches = true,
  }: {
    addresses: readonly string[];
    harness: Harness | undefined;
    resolveBranches?: boolean;
  },
): SessionList {
  const root = realpathSync(layout.root);
  const { projects } = layout.config;
  const branches = resolveBranches
    ? new Map(
        listProjects(systemGit(env), layout).map((project) => {
          if (project.gitFailed === true) {
            projectCheckout(project);
          }
          return [project.id, project.branch] as const;
        }),
      )
    : new Map<string, string>();
  const keys =
    addresses.length === 0
      ? roleAddresses(layout.config).sort()
      : resolveTargetList(projects, addresses);
  const all = keys.map((key): RoleEntry => {
    const { project, role } = splitAddress(key);
    const entry = projects[project]!;
    return {
      address: key,
      base: sessionBase(layout.config, key),
      claudeLaunchCwd: claudeLaunchDirectory(root, layout.config, key),
      codexNativeCwd: codexNativeDirectory(root, layout.config, key),
      cwd: workingDirectory(root, layout.config, key),
      default: entry.defaultRole === key,
      instructions: roleInstructions(root, layout.config, key),
      project,
      role,
      sessions: sessionsAt(registry, key).map((session, index) => ({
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
  const roles =
    harness === undefined
      ? all
      : all
          .map((role) => ({
            ...role,
            sessions: role.sessions.filter((session) => session.harness === harness),
          }))
          .filter(({ sessions }) => sessions.length > 0);
  const listed = new Set(roles.map(({ project }) => project));
  return {
    codexControlSocket: controlSocket(env),
    projects: Object.keys(projects)
      .filter((project) => (addresses.length === 0 && harness === undefined) || listed.has(project))
      .sort()
      .map((project) => ({
        branch: resolveBranches ? branches.get(project)! : "main",
        instructions: projectInstructions(root, layout.config, project),
        name: projects[project]!.name,
        path: resolve(root, projects[project]!.path),
        project,
        short: projects[project]!.short,
      })),
    revision: registry.revision,
    roles,
    root,
    schema: 2,
    // Both directories resolve links the same way, so they agree on one path form. The state
    // directory does not exist before the first write.
    stateDir: existsSync(layout.varDir)
      ? realpathSync(layout.varDir)
      : join(root, relative(layout.root, layout.varDir)),
  };
}

export const sessionListCommand: Handler = storeVerb(
  "session list",
  HARNESS_OPTIONS,
  ({ env, layout }, values, addresses) => {
    const harness = text(values, "harness");
    return sessionList(layout, readRegistry(layout), env, {
      addresses,
      harness: harness === undefined ? undefined : harnessName(harness),
    });
  },
  sessionListText,
  ["[ADDRESS...]"],
);
