// A fresh workspace per case, removed afterwards.
import { afterEach } from "vitest";

import { type GameOptions, Workspace } from "./workspace.ts";

export function workspaces(): (options?: GameOptions) => Workspace {
  const created: Workspace[] = [];
  afterEach(() => {
    for (const ws of created.splice(0)) ws.cleanup();
  });
  return (options) => {
    const ws = new Workspace(options);
    created.push(ws);
    return ws;
  };
}
