// The group of a session in its native app, behind one interface per harness.
import { setTimeout as delay } from "node:timers/promises";

import { applyClaude, establishClaude, inspectClaude, obstacleClaude } from "./claude-grouping.ts";
import type { PanePorts } from "./claude-pane.ts";
import { codexThreadGroup, codexThreadGrouping } from "./codex-grouping.ts";
import { errorMessage, isObject } from "./coordination-cli.ts";
import { frontendFile, readPrivateJson } from "./private-file.ts";
import { runTmux } from "./session-observation.ts";
import type {
  Group,
  Harness,
  Ports,
  Regrouped,
  RoleList,
  Session,
  SessionSettings,
} from "./types.ts";

export interface GroupingContext {
  ports: PanePorts & Pick<Ports, "codexThreadGroup" | "codexThreadGrouping">;
  settings: SessionSettings;
  roleList: RoleList;
  /** Workspace Kit's own state directory. */
  stateDir: string;
  /** The role's session as tmux and the process table show it now. */
  observe: (role: string) => Session | undefined;
  /** The registry now, or null when it changed since roleList. */
  current: () => RoleList | null;
}

/** What each harness implements. SESSION is a live session, verified in its checkout. */
export interface HarnessGrouping {
  /** The session's group, without a change. */
  inspect: (context: GroupingContext, session: Session) => Promise<Group>;
  /** Why the session cannot be regrouped now, or null. */
  obstacle: (context: GroupingContext, session: Session) => Promise<string | null>;
  /** Put the session under its group. It never launches, stops or restarts a session. */
  apply: (context: GroupingContext, session: Session) => Promise<Regrouped>;
  /**
   * Verify the group of a session that `start` just launched, and correct it. SESSION is in its
   * launch directory. FRESH is whether the launch created the conversation.
   */
  establish: (context: GroupingContext, session: Session, fresh: boolean) => Promise<Regrouped>;
}

const claude: HarnessGrouping = {
  inspect: async (context, session) => inspectClaude(context, session),
  obstacle: async (context, session) => obstacleClaude(context, session),
  apply: applyClaude,
  establish: establishClaude,
};

/** The control socket and target of a Codex session, or null when it has no group directory. */
function codexTarget({ roleList }: GroupingContext, session: Session) {
  const nativeCwd = roleList.roles[session.role]?.codexNativeCwd;
  const socket = roleList.codexControlSocket;
  return nativeCwd && socket && session.id
    ? { socket, target: { threadId: session.id, cwd: session.cwd, nativeCwd } }
    : null;
}

const CODEX_NONE: Group = {
  state: "none",
  directory: null,
  reason: "Coordination Kit reports no native Codex directory",
};
const CODEX_BUSY = "The Codex conversation is busy";

async function applyCodex(context: GroupingContext, session: Session): Promise<Regrouped> {
  const found = codexTarget(context, session);
  if (!found) {
    return { action: "unchanged", group: CODEX_NONE };
  }
  const { socket, target } = found;
  const verifyBinding = () => {
    const current = context.observe(session.role);
    if (
      current?.state !== "live" ||
      current.id !== session.id ||
      current.pane !== session.pane ||
      current.cwd !== session.cwd ||
      context.current()?.roles[session.role]?.codexNativeCwd !== target.nativeCwd
    ) {
      throw new Error("Exact live Codex binding changed during grouping");
    }
  };
  const failure = (action: "skipped" | "failed", reason: string): Regrouped => ({
    action,
    reason,
    group: { state: "unverified", directory: null, reason },
  });
  try {
    const group = context.ports.codexThreadGrouping ?? codexThreadGrouping;
    const status = await group(socket, target, verifyBinding);
    return status === "deferred"
      ? failure("skipped", CODEX_BUSY)
      : {
          action: status === "set" ? "regrouped" : "unchanged",
          group: { state: "verified", directory: target.nativeCwd },
        };
  } catch (error) {
    return failure("failed", errorMessage(error));
  }
}

const codex: HarnessGrouping = {
  async inspect(context, session) {
    const found = codexTarget(context, session);
    if (!found) {
      return CODEX_NONE;
    }
    try {
      const read = context.ports.codexThreadGroup ?? codexThreadGroup;
      const { directory } = await read(found.socket, found.target);
      return directory === found.target.nativeCwd
        ? { state: "verified", directory }
        : {
            state: "unverified",
            directory,
            reason: `The conversation is in ${directory}, not ${found.target.nativeCwd}`,
          };
    } catch (error) {
      return { state: "unverified", directory: null, reason: errorMessage(error) };
    }
  },
  async obstacle(context, session) {
    const found = codexTarget(context, session);
    if (!found) {
      return null;
    }
    try {
      const read = context.ports.codexThreadGroup ?? codexThreadGroup;
      return (await read(found.socket, found.target)).idle ? null : CODEX_BUSY;
    } catch (error) {
      return errorMessage(error);
    }
  },
  apply: applyCodex,
  establish: applyCodex,
};

const VIBE_GROUP: Group = {
  state: "unsupported",
  directory: null,
  reason: "Vibe has no session groups",
};
const vibe: HarnessGrouping = {
  inspect: async () => VIBE_GROUP,
  obstacle: async () => null,
  apply: async () => ({ action: "unchanged", group: VIBE_GROUP }),
  establish: async () => ({ action: "unchanged", group: VIBE_GROUP }),
};

const GROUPINGS: Record<Harness, HarnessGrouping> = { claude, codex, mistral: vibe };

export const groupingFor = (harness: Harness): HarnessGrouping => GROUPINGS[harness];

/** PORTS with the real tmux and clock where they are absent. */
export const groupingPorts = (ports: Ports): GroupingContext["ports"] => ({
  ...ports,
  tmux: ports.tmux ?? runTmux,
  now: ports.now ?? (() => Date.now()),
  sleep: ports.sleep ?? ((ms) => delay(ms)),
});

/** The group that `status` reports for SESSION. A session that is not live has none. */
export async function inspectGroup(context: GroupingContext, session: Session): Promise<Group> {
  return session.state === "live"
    ? groupingFor(session.harness).inspect(context, session)
    : { state: "none", directory: null, reason: "The session is not live" };
}

/** The last regroup of a conversation, as status shows it. */
export interface LastRegroup {
  at: string;
  action: string;
  reason?: string;
}

export function readLastRegroup(stateDir: string, id: string | null): LastRegroup | null {
  const found = id === null ? null : readPrivateJson(frontendFile(stateDir, id, "regroup.json"));
  return isObject(found) &&
    typeof found.at === "string" &&
    typeof found.action === "string" &&
    (found.reason === undefined || typeof found.reason === "string")
    ? {
        at: found.at,
        action: found.action,
        ...(found.reason === undefined ? {} : { reason: found.reason }),
      }
    : null;
}
