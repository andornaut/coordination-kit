// The environment variables that say which conversation runs a command.
import type { Harness } from "../../registry/schema.ts";

/** The variable each harness sets to the ID of the running conversation. */
export const CONVERSATION_VARIABLES: Readonly<Partial<Record<Harness, string>>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  pi: "PI_SESSION_ID",
  "pi-roam": "PI_ROAM_SESSION_ID",
};

/**
 * Every variable that ties a process to a conversation. A process for another one must not have
 * them.
 */
export const CALLER_VARIABLES: readonly string[] = [
  ...Object.values(CONVERSATION_VARIABLES),
  "COORDINATION_KIT_VIBE_ADDRESS",
  "PI_SESSION_FILE",
  "VIBE_SESSION",
];

/** `env` without the variables of `CALLER_VARIABLES`. */
export function withoutCaller(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !CALLER_VARIABLES.includes(name)),
  );
}
