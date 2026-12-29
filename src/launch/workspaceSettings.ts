import { basename } from "node:path";

import { launchSettings } from "../core/configuration/launch.ts";
import { loadLayout, type WorkspaceConfig } from "../core/configuration/layout.ts";
import { readUserConfig } from "../core/configuration/userConfig.ts";
import type { WorkspaceSettings } from "./types.ts";

/** A tmux session name: no `.` or `:`, which tmux targets use. */
const TMUX_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/**
 * The suffix of the tmux sessions of ROOT: none for a workspace of one project, else the
 * root's name as tmux accepts it.
 */
function tmuxSuffix(root: string, projects: object): string | null {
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
