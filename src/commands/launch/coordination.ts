// The roles, messages and work of a root for the launch layer, which imports no store. Every call
// loads the layout and the registry anew, and acts as the operator, whichever session runs the
// command.
import type { Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import type { Coordination, SessionEntry, SessionList } from "../../launch/index.ts";
import { readRegistry } from "../../registry/store.ts";
import { readAttention, selectedRoles } from "../../status/collect.ts";
import { storeSend, storeWakeWaiting } from "../../store/messages/service.ts";
import { withoutSession } from "../../store/sessions/identity.ts";
import { storeSessionRebind } from "../../store/sessions/rebind.ts";
import { storeLead, storeRecordJoin } from "../../store/sessions/service.ts";
import { extensionPath } from "../harness/extension.ts";
import { sessionCheck } from "../sessionCheck.ts";
import { sessionList } from "../sessionList.ts";
import { storeContext } from "../store/context.ts";
import { resumeWakes } from "../wake.ts";

/** The roles and sessions of `layout`, keyed for the launch layer. */
export function launchSessions(layout: Layout, env: NodeJS.ProcessEnv): SessionList {
  // Launch consumes roles, sessions and instructions, not branch, so it needs no Git read.
  const all = { addresses: [], harness: undefined, resolveBranches: false };
  const { codexControlSocket, projects, revision, roles, root } = sessionList(
    layout,
    readRegistry(layout),
    env,
    all,
  );
  const sessions = roles.flatMap((role) =>
    role.sessions.map((session): SessionEntry => {
      const { address, base, cwd, project } = role;
      return {
        ...session,
        address,
        cwd,
        project,
        title: base,
      };
    }),
  );
  return {
    codexControlSocket,
    projects: Object.fromEntries(
      projects.map(({ instructions, project }) => [project, { instructions }]),
    ),
    revision,
    roles: Object.fromEntries(
      roles.map((role) => [
        role.address,
        { ...role, sessions: role.sessions.map(({ name }) => name) },
      ]),
    ),
    root,
    sessions: Object.fromEntries(sessions.map((session) => [session.name, session])),
  };
}

/** The coordination of `root`, as the operator. */
export function coordinationOf(caller: Io, root: string): Coordination {
  const io = { ...caller, env: withoutSession(caller.env) };
  const context = () => storeContext(io, root);
  return {
    joinSession: async ({ address, conversation, harness }) => {
      const request = { address, conversation, harness, version: VERSION };
      const { items, lost, session } = await storeRecordJoin(context(), request);
      return { items, lost, name: session.name };
    },
    piExtension: () => extensionPath(io, "pi"),
    rebindSession: async (reset) => {
      await storeSessionRebind(context(), { ...reset, version: VERSION });
    },
    sendMessage: async (request) => {
      const { message, wake } = await storeSend(context(), request);
      const { id, senderVerification, state } = message;
      return { id, senderVerification, state, wake: wake.status };
    },
    sessionCheck: async (roles) => {
      const { env, layout } = context();
      return sessionCheck(env, layout, readRegistry(layout), roles);
    },
    sessionList: () => {
      const { env, layout } = context();
      return launchSessions(layout, env);
    },
    setLead: async (roles, harness) => (await storeLead(context(), { harness, roles })).leads,
    setWakesPaused: async (paused) => {
      const at = context();
      await (paused ? setWorkspaceWakePaused(at.layout, true) : resumeWakes(at));
    },
    store: () => {
      const { layout } = context();
      const { pendingQuestions, store } = readAttention(layout, selectedRoles(layout, []));
      return { ...store, pendingQuestions: pendingQuestions ?? [] };
    },
    wakeSession: ({ address, name }, again) =>
      storeWakeWaiting(context(), { address, again, session: name }),
    wakesPaused: () => workspaceWakePaused(context().layout),
  };
}
