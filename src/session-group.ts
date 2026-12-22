import { basename } from "node:path";

import type { CrewEntry, CrewList } from "./types.ts";

/**
 * The heading and Pi Roam project of CREW's sessions: the workspace for the crew of a single-crew
 * app, else its app.
 */
export function sessionGroup({ crews, root }: CrewList, crew: CrewEntry): string {
  if (crew.codexNativeCwd !== root) {
    return crew.app;
  }
  return (
    Object.values(crews).find(({ cwd }) => cwd === root)?.app ??
    basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-")
  );
}
