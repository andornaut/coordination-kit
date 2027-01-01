// The environment variables that say which conversation runs a command.
import type { Harness } from "../../registry/schema.ts";

/**
 * The variable that has the ID of the running conversation of each harness. Claude and Codex set their
 * own; Coordination Kit sets the others. Pi without the kit's extension has only `PI_VARIABLE`,
 * and a Grok that the user opened only `GROK_VARIABLE`.
 */
export const CONVERSATION_VARIABLES: Readonly<Record<Harness, string>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  grok: "COORDINATION_KIT_GROK_SESSION_ID",
  pi: "COORDINATION_KIT_PI_SESSION_ID",
  "pi-roam": "PI_ROAM_SESSION_ID",
  vibe: "COORDINATION_KIT_VIBE_SESSION_ID",
};

/** The variable that Pi sets for its bash tool. In an in-process subagent it has the subagent's ID. */
const PI_VARIABLE = "PI_SESSION_ID";

/**
 * The variable that Grok sets for its shell: the conversation that runs the command, also one that `/new`
 * started. In a subagent it has the subagent's ID.
 */
export const GROK_VARIABLE = "GROK_SESSION_ID";

/** The conversation of HARNESS that `env` names, or undefined. */
export const conversationIn = (env: NodeJS.ProcessEnv, harness: Harness): string | undefined =>
  env[CONVERSATION_VARIABLES[harness]] ||
  (harness === "pi" ? env[PI_VARIABLE] : harness === "grok" ? env[GROK_VARIABLE] : undefined);

/**
 * Every variable that ties a process to a conversation. A process for another one must not have
 * them.
 */
export const CALLER_VARIABLES: readonly string[] = [
  ...Object.values(CONVERSATION_VARIABLES),
  PI_VARIABLE,
  GROK_VARIABLE,
  "PI_SESSION_FILE",
  "VIBE_SESSION",
];

/** `env` without the variables of `CALLER_VARIABLES`. */
export function withoutCaller(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !CALLER_VARIABLES.includes(name)),
  );
}
