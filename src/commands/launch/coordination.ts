// The roles, messages and work of a root for the launch layer, which imports no store. Every call
// loads the layout and the registry anew, and all but `sendAsCaller`, `itemAddress` and `giveItem` act
// as the operator, whichever session runs the command.
import { withoutCaller } from "../../adapters/shared/caller.ts";
import { codexControlSocket } from "../../adapters/shared/endpoints.ts";
import type { Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import type { Coordination, LaunchPorts, SessionEntry, SessionList } from "../../launch/index.ts";
import { readRegistry } from "../../registry/store.ts";
import { readAttention, selectedRoles } from "../../status/collect.ts";
import { storePeekMessage, storeSend, storeWakeWaiting } from "../../store/messages/service.ts";
import { storeFollowClears, storeSessionRebind } from "../../store/sessions/rebind.ts";
import {
  storeLead,
  storeNextTask,
  storeRecordJoin,
  storeStoppedRemove,
} from "../../store/sessions/service.ts";
import { StoreError } from "../../store/types.ts";
import { extensionPath } from "../harness/extension.ts";
import { sessionCheck } from "../sessionCheck.ts";
import { sessionList } from "../sessionList.ts";
import { storeContext } from "../store/context.ts";
import { sendAsCaller } from "../store/sender.ts";
import { resumeWakes } from "../wake.ts";
import { itemLosers, itemStarts } from "./itemStart.ts";

/** The roles and sessions of `layout`, keyed for the launch layer. */
export function launchSessions(layout: Layout, env: NodeJS.ProcessEnv): SessionList {
  // Launch consumes roles, sessions and instructions, not branch, so it needs no Git read.
  const all = { addresses: [], harness: undefined, resolveBranches: false };
  const { projects, revision, roles, workspace } = sessionList(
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
    codexControlSocket: codexControlSocket(env),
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
    root: workspace,
    sessions: Object.fromEntries(sessions.map((session) => [session.name, session])),
  };
}

/** The coordination of `root`, as the operator. */
export function coordinationOf(caller: Io, root: string): Coordination {
  const io = { ...caller, env: withoutCaller(caller.env) };
  const context = () => storeContext(io, root);
  return {
    ...itemStarts(caller, root),
    followClears: (names) => storeFollowClears(context(), names),
    itemLosers: () => itemLosers(context()),
    joinSession: async ({ address, conversation, harness }) => {
      const request = { address, conversation, harness, start: true, version: VERSION };
      const { items, lost, session } = await storeRecordJoin(context(), request);
      return { items, lost, name: session.name };
    },
    messageClosed: async (id) => {
      try {
        return (await storePeekMessage(context(), id)).message.state === "closed";
      } catch (error) {
        if (error instanceof StoreError && error.code === "message-unknown") {
          return false;
        }
        throw error;
      }
    },
    nextTask: (address) => storeNextTask(context(), address),
    piExtension: () => extensionPath(io, "pi"),
    rebindSession: async (reset) => {
      await storeSessionRebind(context(), { ...reset, version: VERSION });
    },
    removeStopped: (session) => storeStoppedRemove(context(), session),
    sendAsCaller: (message) => sendAsCaller(caller, root, message),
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

/** What the launch layer needs to act on the sessions of `root` for the command of `io`. */
export const launchPorts = (io: Io, root: string): LaunchPorts => ({
  ...(io.entry === undefined ? {} : { entry: io.entry }),
  coordination: coordinationOf(io, root),
  env: io.env,
});
