// A fresh workspace per case, removed afterwards.
import { afterEach } from "vitest";

import { Workspace } from "./workspace.ts";

export function workspaces(): () => Workspace {
  const created: Workspace[] = [];
  afterEach(() => {
    for (const ws of created.splice(0)) ws.cleanup();
  });
  return () => {
    const ws = new Workspace();
    created.push(ws);
    return ws;
  };
}
