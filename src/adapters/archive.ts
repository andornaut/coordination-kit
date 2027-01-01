// Whether the user archived a session in its harness.
import { join } from "node:path";

import type { SessionRecord } from "../registry/schema.ts";
import { claudeArchived } from "./claude/archive.ts";
import { codexArchived } from "./codex/lineage.ts";
import { lastAct } from "./shared/kitAct.ts";

/**
 * Whether the user archived the session in the Claude app, Codex or Pi Roam. VAR-DIR is the state
 * directory of its workspace. STOPPED is whether its harness shows that it does not run: only an archive
 * stops a Pi Roam session, and `session stop`, which archives one too, records its own.
 */
export function userArchived(
  env: NodeJS.ProcessEnv,
  varDir: string,
  { conversation, harness }: Pick<SessionRecord, "conversation" | "harness">,
  stopped: boolean,
): boolean {
  switch (harness) {
    case "claude":
      return claudeArchived(env, varDir, conversation);
    case "codex":
      return codexArchived(env, conversation);
    case "pi-roam":
      return stopped && lastAct(join(varDir, "launch"), { conversation })?.act === "started";
    default:
      return false;
  }
}
