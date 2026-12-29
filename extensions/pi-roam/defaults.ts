// The Session defaults of a project: its folder, and the model and thinking level that the sessions
// that are made on the page start with.
import { ThingsList, withTicks, Workspace, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";

import { isRoot, workspaceRoot } from "./root.ts";

type Root = Parameters<typeof nearestDefaults>[1];

const thisMachine = async (ctx: Root) =>
  (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;

/** The Session defaults that PROJECT was made with, never those that it takes from above. */
async function ownDefaults(project: WorkspaceId, ctx: Root) {
  const { list } = await ctx.get(ThingsList, {
    from: "here",
    kind: SessionDefaultsKind.name,
    workspace: project,
  });
  // A list has rows only while it is followed.
  const followed = await list.watch(ctx);
  const own = followed.value.rows.find(({ fixed }) => fixed);
  await followed.stop();
  return (
    own && ctx.get(SessionDefaultsKind.contract, { thing: own.thing, workspace: project } as never)
  );
}

/** The one of PROJECTS below PI that has NAME and whose folder is in the same workspace as FOLDER. */
export async function findProject(
  projects: readonly {
    readonly name: string;
    readonly parent: string | null;
    readonly workspace: WorkspaceId;
  }[],
  { folder, name, pi }: { folder: string; name: string; pi: WorkspaceId },
  ctx: Root,
) {
  const wanted = workspaceRoot(folder);
  for (const { workspace } of projects.filter((row) => row.name === name && row.parent === pi)) {
    const { location, model } = await nearestDefaults(workspace, ctx);
    const root = location?.kind === "folder" ? workspaceRoot(location.location.folder) : null;
    if (root !== null && root === wanted) {
      return { model, workspace };
    }
  }
  return undefined;
}

/**
 * Give the one of PROJECTS whose own folder is exactly FROM the folder FOLDER and the name NAME, after a move
 * or rename of the workspace. Return whether a project has them now, also when one had them before.
 */
export async function moveProject(
  projects: readonly { readonly name: string; readonly workspace: WorkspaceId }[],
  { folder, from, name }: { folder: string; from: string; name: string },
  ctx: Root,
): Promise<boolean> {
  if (from !== folder && isRoot(from)) {
    throw new Error(`${from} is a workspace`);
  }
  const machine = await thisMachine(ctx);
  const found = [];
  let isDone = false;
  for (const project of projects) {
    const own = await ownDefaults(project.workspace, ctx);
    const location = own?.defaults?.value.location;
    if (own && location?.kind === "folder" && location.location.machine === machine) {
      if (location.location.folder === from) {
        found.push({ own, workspace: project.workspace });
      }
      isDone ||= location.location.folder === folder && project.name === name;
    }
  }
  const [one, other] = found;
  if (!one) {
    return isDone;
  }
  if (other) {
    throw new Error(`several projects have the folder ${from}`);
  }
  const named = withTicks(await ctx.get(Workspace, { workspace: one.workspace }), "rename");
  const held = withTicks(one.own, "edit");
  if (!named || !held) {
    throw new Error(`the project with the folder ${from} cannot be changed`);
  }
  // The folder last: until then a repeat finds the project again.
  await named.setName({ name }, ctx);
  await held.setFields({ location: { kind: "folder", location: { folder, machine } } }, ctx);
  return true;
}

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
  ctx: Root,
): Promise<void> {
  const own = await ownDefaults(project, ctx);
  if (!own) {
    throw new Error("the project has no Session defaults of its own");
  }
  const held = withTicks(own, "edit");
  if (!held) {
    throw new Error("the Session defaults of the project cannot be changed");
  }
  const { location, model: now } = held.defaults.value;
  const root = location?.kind === "folder" ? workspaceRoot(location.location.folder) : null;
  const machine = await thisMachine(ctx);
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
