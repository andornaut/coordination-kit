import { launchSettings } from "../core/configuration/launch.ts";
import { loadLayout, type WorkspaceConfig, workspaceName } from "../core/configuration/layout.ts";
import { readUserConfig } from "../core/configuration/userConfig.ts";
import type { WorkspaceSettings } from "./types.ts";

/** The suffix of the tmux sessions of ROOT: none for a workspace of one project, else its name. */
const tmuxSuffix = (root: string, projects: WorkspaceConfig["projects"]): string | null =>
  Object.keys(projects).length === 1 ? null : workspaceName(root, projects);

/**
 * The settings that CONFIG and the user's configuration give the sessions and the delivery runner
 * of ROOT.
 */
export function workspaceSettings(
  root: string,
  { launch, projects }: Pick<WorkspaceConfig, "launch" | "projects">,
): WorkspaceSettings {
  const user = readUserConfig();
  const { delivery, harnesses, mode, sources } = launchSettings(launch, user);
  return {
    ...harnesses,
    deliveryManaged: delivery.managed,
    deliveryNotify: [...delivery.notify],
    mode,
    sources,
    tmuxSessionSuffix: tmuxSuffix(root, projects),
    autoUpdate: user.autoUpdate,
    trustedParents: user.trustedParents,
  };
}

/** The settings of the workspace at ROOT. */
export const readWorkspaceSettings = (root: string): WorkspaceSettings =>
  workspaceSettings(root, loadLayout(root).config);
