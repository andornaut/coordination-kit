// The review of a work item by a model of the server. Only a session can call the model of every
// provider, so each review has one of its own, which is removed when it ends.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

import {
  BACKGROUND_CONTEXT,
  type Context,
  reportError,
  sessionOf,
  withTicks,
  Workspace,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
  makeWorkspace,
  OneThing,
  type ServerRuntime,
  Things,
} from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

import { coordinationKitPlugin, SessionWorker } from "./plugin.ts";

type Host = ServerRuntime["host"];

const NAME = "Coordination Kit review ";

/** Whether NAME is that of a session that {@link review} made. */
export const isReview = (name: string): boolean =>
  /^Coordination Kit review [\da-f-]{36}$/.test(name);

/** Remove the session of a review that is over. The next start of the server tries again after a failure. */
export const removeReview = (session: WorkspaceId, host: Host): Promise<void> =>
  host
    .root(async (ctx) => {
      const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
      const above = withTicks(await ctx.get(Workspace, { workspace }), "move");
      await above?.removeWorkspace({ workspace: session }, ctx);
    }, BACKGROUND_CONTEXT)
    .catch((error: unknown) =>
      reportError(
        "andornaut.coordination-kit: a review cannot be removed",
        error,
        BACKGROUND_CONTEXT,
      ),
    );

/** What the model CHOICE answers to PROMPT, in the form of the JSON schema SCHEMA. */
export async function review(
  choice: ModelChoice,
  prompt: string,
  schema: object,
  host: Host,
  context: Context,
): Promise<unknown> {
  // Not cancelled, so that the session it makes is known and removed.
  const { workspace } = await host.root(async (ctx) => {
    const things = await ctx.get(Things, {});
    const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
    return makeWorkspace(
      things,
      SessionWorkspace,
      {
        by: { kind: "plugin", plugin: coordinationKitPlugin.name },
        input: {
          // Without a folder, Pi Roam makes one that it never removes.
          location: { kind: "folder", location: { folder: tmpdir(), machine } },
          model: choice,
        },
        name: `${NAME}${randomUUID()}`,
        workspace: await things.pi({}, ctx),
      },
      ctx,
    );
  }, BACKGROUND_CONTEXT);
  try {
    return await host.root(
      async (ctx) =>
        (await ctx.get(SessionWorker, { session: sessionOf(workspace) })).report(
          { prompt, schema },
          ctx,
        ),
      context,
    );
  } finally {
    await removeReview(workspace, host);
  }
}
