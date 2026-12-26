import { readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import type { SessionList } from "../coordination.ts";
import { workspaceLayout } from "../workspace.ts";
import { conversationsOf } from "./plan.ts";

const ID_LENGTH = 36;

/**
 * Delete the private files of conversations that no session has. The caller holds the lifecycle
 * lock, and SESSION-LIST was read under it.
 */
export function pruneConversations(sessionList: SessionList): void {
  const { stateDir } = workspaceLayout(sessionList);
  const kept = new Set(Object.values(sessionList.sessions).flatMap((s) => [...conversationsOf(s)]));
  for (const directory of ["session-frontends", "startup-instructions"]) {
    const path = resolve(stateDir, directory);
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      continue;
    }
    for (const name of names) {
      const id = name.slice(0, ID_LENGTH);
      if (CONVERSATION_ID_PATTERN.test(id) && !kept.has(id)) {
        rmSync(resolve(path, name), { force: true });
      }
    }
  }
}
