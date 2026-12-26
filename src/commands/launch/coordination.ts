// The crews, messages and work of a root for the launch layer, which imports no store. Every call
// loads the layout and the registry anew, and acts as the operator, whichever session runs the command.
import type { Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import { localGit } from "../../core/git.ts";
import type { Coordination, CrewList, SessionEntry } from "../../launch/index.ts";
import { readRegistry } from "../../registry/store.ts";
import { collectStatus } from "../../status/collect.ts";
import { CLOSED, collectInventory } from "../../status/inventory.ts";
import { storeSend } from "../../store/messages/service.ts";
import { withoutSession } from "../../store/sessions/identity.ts";
import { storeSessionRebind } from "../../store/sessions/rebind.ts";
import { storeRecordJoin, storeTransfer } from "../../store/sessions/service.ts";
import { crewCheck } from "../crewCheck.ts";
import { crewList } from "../crewList.ts";
import { extensionPath } from "../harness/extension.ts";
import { storeContext } from "../store/context.ts";
import { resumeWakes } from "../wake.ts";

/** The crews and sessions of `layout`, keyed for the launch layer. */
export function launchCrews(layout: Layout, env: NodeJS.ProcessEnv): CrewList {
  const all = { addresses: [], harness: undefined };
  const { apps, codexControlSocket, crews, revision, root } = crewList(
    layout,
    readRegistry(layout),
    env,
    all,
  );
  const sessions = crews.flatMap((crew) =>
    crew.sessions.map((session): SessionEntry => {
      const { address, app, claudeLaunchCwd, codexNativeCwd, cwd } = crew;
      return { ...session, app, claudeLaunchCwd, codexNativeCwd, crew: address, cwd };
    }),
  );
  return {
    apps: Object.fromEntries(apps.map(({ app, instructions }) => [app, { instructions }])),
    codexControlSocket,
    crews: Object.fromEntries(
      crews.map((crew) => [
        crew.address,
        { ...crew, sessions: crew.sessions.map(({ name }) => name) },
      ]),
    ),
    revision,
    root,
    sessions: Object.fromEntries(sessions.map((session) => [session.name, session])),
  };
}

/** The coordination of `root`, as the operator. */
export function coordinationOf(caller: Io, root: string): Coordination {
  const io = { ...caller, env: withoutSession(caller.env) };
  const context = () => storeContext(io, root);
  return {
    crewCheck: async (crews) => {
      const { env, layout } = context();
      return crewCheck(env, layout, readRegistry(layout), crews);
    },
    crewList: () => {
      const { env, layout } = context();
      return launchCrews(layout, env);
    },
    joinCrew: async ({ conversation, crew, harness }) => {
      const request = { address: crew, conversation, harness, version: VERSION };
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
    setWakesPaused: async (paused) => {
      const at = context();
      await (paused ? setWorkspaceWakePaused(at.layout, true) : resumeWakes(at));
    },
    store: () => {
      const { pendingQuestions, staleServers, store, unread } = collectStatus(root);
      return { ...store, pendingQuestions, staleServers, unread };
    },
    transferLead: async (crews, harness) =>
      (await storeTransfer(context(), { crews, harness })).crews,
    wakesPaused: () => workspaceWakePaused(context().layout),
    workList: () => {
      const { apps, items, store } = collectInventory(localGit(io.env), root);
      return {
        apps: apps.map(({ app, checkout, main, path, reason }) => ({
          app,
          checkout: checkout ?? path,
          main,
          reason,
        })),
        items: items
          .filter(({ milestone }) => !CLOSED.has(milestone))
          .map(({ app, assignee, blocked, id, milestone, title }) => ({
            app,
            blocked,
            id,
            milestone,
            session: assignee,
            title: title ?? id,
          })),
        storeRead: store.status !== "unavailable",
      };
    },
  };
}
