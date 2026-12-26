import { basename } from "node:path";

import { type LaunchConfig, TMUX_NAME } from "../core/configuration/launch.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { Refusal } from "./refusal.ts";
import type { WorkspaceSettings } from "./types.ts";

/** The settings that LAUNCH gives the sessions and the delivery runner of ROOT. */
export function workspaceSettings(root: string, launch: LaunchConfig): WorkspaceSettings {
  const { delivery, harnesses, mode, stopTimeoutSeconds, tmuxSessionSuffix } = launch;
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  return {
    ...harnesses,
    deliveryManaged: delivery.managed,
    deliveryNotify: [...delivery.notify],
    mode,
    stopTimeoutSeconds,
    tmuxSessionSuffix: tmuxSessionSuffix ?? (TMUX_NAME.test(inferred) ? inferred : "workspace"),
  };
}

/** The `launch` settings of coordination-kit.json at ROOT. A root without them starts no sessions. */
export function readWorkspaceSettings(root: string): WorkspaceSettings {
  const { config, configFile } = loadLayout(root);
  if (config.launch === undefined) {
    throw new Refusal(
      "launch-not-configured",
      `this root starts no sessions: add "launch": {} to ${configFile}, ` +
        "or run init with the path of an app",
      { path: configFile },
    );
  }
  return workspaceSettings(root, config.launch);
}
