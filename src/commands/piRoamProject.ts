// The Pi Roam project of a workspace, after the folder or the name of the workspace changed.
import { realpathSync } from "node:fs";

import { type Layout, workspaceName } from "../core/configuration/layout.ts";
import { type LaunchProblem, movePiRoamProject, type SystemPorts } from "../launch/index.ts";
import { writtenRegistry } from "../registry/store.ts";

/**
 * Let the Pi Roam project follow the workspace of `layout`, which was at `from`. Without a Pi Roam session
 * the workspace has none.
 */
export function followInPiRoam(ports: SystemPorts, layout: Layout, from: string): LaunchProblem[] {
  const isUsed = writtenRegistry(layout)?.sessions.some(({ harness }) => harness === "pi-roam");
  const root = realpathSync(layout.root);
  const name = workspaceName(root, layout.config.projects);
  return isUsed === true
    ? movePiRoamProject(ports, layout.config.launch, { from, name, root })
    : [];
}
