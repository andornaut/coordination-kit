import { basename } from "node:path";

import type { WorkspaceConfig } from "../core/configuration/config.ts";
import { launchSettings, TMUX_NAME } from "../core/configuration/launch.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { readUserConfig } from "../core/configuration/userConfig.ts";
import type { WorkspaceSettings } from "./types.ts";

/**
 * The suffix of the tmux sessions of ROOT by default: none for a workspace of one project, else the
 * root's name as tmux accepts it.
 */
function defaultSuffix(root: string, projects: object): string | null {
  if (Object.keys(projects).length === 1) {
    return null;
  }
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  return TMUX_NAME.test(inferred) ? inferred : "workspace";
}

/**
 * The settings that CONFIG and the user's configuration give the sessions and the delivery runner
 * of ROOT.
 */
export function workspaceSettings(
  root: string,
  { launch, projects }: Pick<WorkspaceConfig, "launch" | "projects">,
): WorkspaceSettings {
  const user = readUserConfig();
  const { delivery, harnesses, mode, sources, tmuxSessionSuffix } = launchSettings(launch, user);
  return {
    ...harnesses,
    deliveryManaged: delivery.managed,
    deliveryNotify: [...delivery.notify],
    mode,
    sources,
    tmuxSessionSuffix: tmuxSessionSuffix ?? defaultSuffix(root, projects),
    trustedParents: user.trustedParents,
  };
}

/** The settings of the workspace at ROOT. */
export const readWorkspaceSettings = (root: string): WorkspaceSettings =>
  workspaceSettings(root, loadLayout(root).config);
