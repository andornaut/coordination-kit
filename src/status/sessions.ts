// Whether each session runs, from what its pane or server shows and from what its connection to the
// wake service, its live marker or the Codex app server says.
import type { Harness } from "../registry/schema.ts";
import type { RunState } from "../store/sessions/running.ts";

interface SessionFacts {
  readonly name: string;
  readonly address: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
}

/** A session with what the launch layer observed of it, which adds its own fields. */
export interface StatusSession extends SessionFacts {
  /** `blocked` is a pane that the kit cannot take for the session, or a prompt that waits in it. */
  readonly state: "live" | "stopped" | "blocked" | "unknown";
  /** Why the state is `blocked` or `unknown`, or where a session without a pane runs. */
  readonly reason?: string;
  readonly pane?: string;
  readonly waitsForAnswer?: boolean;
  /** The user archived it in the Claude app or in Pi Roam, so only a start that names its address brings it back. */
  readonly archived?: true;
}

const OUTSIDE = "It runs, but in no tmux pane of the kit";
const LOADED = "No tmux pane shows it, but the Codex app server has its conversation loaded";
const NO_SOCKET = "No tmux pane shows it, and the Codex control socket does not answer";
const UNPROVEN =
  "No tmux pane shows it, and without a connection to the wake service nothing tells whether it runs. " +
  "If it does, exit it, then run session start";
const UNCHECKED = "Whether it runs could not be checked";

/** The state of a session that no pane shows running. ENDED is whether its own pane shows that it ended. */
function unseenState(
  harness: Harness,
  run: RunState | undefined,
  ended: boolean,
): Pick<StatusSession, "reason" | "state"> {
  if (run === false) {
    return { state: "stopped" };
  }
  if (run === true && harness !== "codex") {
    return { reason: OUTSIDE, state: "live" };
  }
  // The app server keeps the conversation of a Codex session loaded for a while after its end.
  if (ended) {
    return { state: "stopped" };
  }
  const reasons = new Map([
    [true, LOADED],
    [null, NO_SOCKET],
    ["assumed", UNPROVEN],
  ] as [RunState | undefined, string][]);
  return { reason: reasons.get(run) ?? UNCHECKED, state: "unknown" };
}

/**
 * The sessions by name. `observed` holds those that the launch layer observed, and `states` what
 * runs by the other evidence. Only its server knows a Pi Roam session.
 */
export function statusSessions(
  sessions: readonly SessionFacts[],
  observed: readonly StatusSession[],
  states: ReadonlyMap<string, RunState>,
): StatusSession[] {
  return sessions.map((facts): StatusSession => {
    const seen = observed.find(({ name }) => name === facts.name);
    const { address, conversation, harness, lead, name } = facts;
    if (
      seen !== undefined &&
      (harness === "pi-roam" || seen.state === "live" || seen.state === "blocked")
    ) {
      return seen;
    }
    const { reason, ...known } = seen ?? { address, conversation, harness, lead, name };
    const unseen = unseenState(
      harness,
      states.get(name),
      seen?.state === "stopped" && seen.pane !== undefined,
    );
    // Why the pane is unknown says more than what is missing besides.
    const why = unseen.state === "unknown" && reason !== undefined ? { reason } : {};
    return { ...known, ...unseen, ...why };
  });
}
