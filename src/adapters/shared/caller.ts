// The environment variables that say which conversation runs a command.
import type { Harness } from "../../registry/schema.ts";

/**
 * The variable that has the ID of the running conversation of each harness. Claude, Codex and Pi set
 * their own; Coordination Kit sets those of Pi Roam and Vibe, and Pi's for the programs that Pi itself starts.
 */
export const CONVERSATION_VARIABLES: Readonly<Record<Harness, string>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  pi: "PI_SESSION_ID",
  "pi-roam": "PI_ROAM_SESSION_ID",
  vibe: "COORDINATION_KIT_VIBE_SESSION_ID",
};

/**
 * Every variable that ties a process to a conversation. A process for another one must not have
 * them.
 */
export const CALLER_VARIABLES: readonly string[] = [
  ...Object.values(CONVERSATION_VARIABLES),
  "PI_SESSION_FILE",
  "VIBE_SESSION",
];

/** `env` without the variables of `CALLER_VARIABLES`. */
export function withoutCaller(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !CALLER_VARIABLES.includes(name)),
  );
}
