// The model and thinking level in the Session defaults of a project, which the sessions that are made
// on the page start with.
import { ThingsList, withTicks, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import type { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";

import { workspaceRoot } from "./root.ts";

/**
 * Set MODEL and THINKING, as far as they are given, in the Session defaults that PROJECT was made
 * with, never in those that it takes from above. Refused unless the project's folder is on this
 * machine and in the workspace of FOLDER.
 */
export async function setDefaults(
  project: WorkspaceId,
  folder: string,
  {
    model,
    thinking,
  }: { model?: Pick<ModelChoice, "model" | "provider">; thinking?: ModelChoice["thinking"] },
  ctx: Parameters<typeof nearestDefaults>[1],
): Promise<void> {
  const { list } = await ctx.get(ThingsList, {
    from: "here",
    kind: SessionDefaultsKind.name,
    workspace: project,
  });
  // A list has rows only while it is followed.
  const followed = await list.watch(ctx);
  const own = followed.value.rows.find(({ fixed }) => fixed);
  await followed.stop();
  if (!own) {
    throw new Error("the project has no Session defaults of its own");
  }
  const held = withTicks(
    await ctx.get(SessionDefaultsKind.contract, { thing: own.thing, workspace: project } as never),
    "edit",
  );
  if (!held) {
    throw new Error("the Session defaults of the project cannot be changed");
  }
  const { location, model: now } = held.defaults.value;
  const root = location?.kind === "folder" ? workspaceRoot(location.location.folder) : null;
  const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value;
  if (
    root === null ||
    root !== workspaceRoot(folder) ||
    location?.kind !== "folder" ||
    location.location.machine !== machine
  ) {
    throw new Error("the folder of the project is not in the workspace");
  }
  const chosen = model ?? now;
  if (!chosen) {
    throw new Error("the project has no default model that the effort could apply to");
  }
  const next = {
    model: chosen.model,
    provider: chosen.provider,
    thinking: thinking ?? now?.thinking ?? ("medium" as const),
  };
  if (
    next.model !== now?.model ||
    next.provider !== now.provider ||
    next.thinking !== now.thinking
  ) {
    await held.setFields({ model: next }, ctx);
  }
}
