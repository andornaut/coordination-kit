// What the launch layer needs of the roles, messages and work of one root. The commands supply it,
// so that this layer imports no store. Every call reads anew and acts as the operator.
import type { Harness } from "../registry/schema.ts";

/** A problem or warning of the session check. */
interface SessionProblem {
  readonly code: string;
  readonly message: string;
  readonly subject: string;
}

/** The process that is proven to run a conversation. */
export interface FrontendProof {
  readonly conversation: string;
  readonly cwd: string;
  readonly pid: number;
  readonly startTime: string;
}

/** The directories of a role's sessions. */
interface Directories {
  /** Where the sessions work: the project's directory in its primary checkout. */
  readonly cwd: string;
  /** The directory that groups the Codex conversations: the root or `cwd`. */
  readonly codexNativeCwd: string;
  /** Where a Claude session launches: the root or `cwd`. */
  readonly claudeLaunchCwd: string;
}

export interface RoleEntry extends Directories {
  readonly address: string;
  readonly project: string;
  /** The base of its session names. */
  readonly base: string;
  /** The absolute path of the role's own instructions, null when there are none. */
  readonly instructions: string | null;
  /** The names of its sessions; the first is the lead. */
  readonly sessions: readonly string[];
}

/** A session. Its conversation identifies it: several sessions share one directory. */
export interface SessionEntry extends Directories {
  /** Unique in the root. It names the tmux window, the Claude title and the Codex thread. */
  readonly name: string;
  /** The address of its role. */
  readonly address: string;
  readonly project: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
  /** The Claude conversations this one was cleared from with `/clear`, oldest first. */
  readonly clearedFrom: readonly string[];
  /** The Codex conversations this one was reset from, oldest first. */
  readonly codexResetFrom: readonly string[];
  /** The proof of a running Vibe or Pi session, whose command line does not prove it. */
  readonly frontend: FrontendProof | null;
}

/** The projects by ID, the roles by address and the sessions by name. */
export interface SessionList {
  readonly revision: number;
  readonly root: string;
  readonly codexControlSocket: string;
  /** The absolute path of each project's instructions, null when the file is missing. */
  readonly projects: Readonly<Record<string, { readonly instructions: string | null }>>;
  readonly roles: Readonly<Record<string, RoleEntry>>;
  readonly sessions: Readonly<Record<string, SessionEntry>>;
}

export interface Work {
  /** The work items the session has, as `PROJECT:WORK_ID`. */
  readonly items: readonly string[];
  /** Those another session took from it since its last start. */
  readonly lost: readonly { readonly item: string; readonly session: string }[];
}

/** What a session check reads about one session; null is unknown. */
export interface SessionCheckEntry extends Work {
  readonly name: string;
  readonly address: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly exists: boolean | null;
  readonly running: boolean | null;
  readonly socket: boolean | null;
}

export interface SessionCheckReport {
  readonly ok: boolean;
  readonly revision: number;
  readonly sessions: readonly SessionCheckEntry[];
  readonly problems: readonly SessionProblem[];
  readonly warnings: readonly SessionProblem[];
}

/** The questions that wait for an answer. */
export interface CoordinationStore {
  /** `absent` means that nothing is recorded. */
  readonly status: "available" | "absent" | "unavailable";
  readonly reason?: string;
  /** SESSION asked it, or is null when that session has left. */
  readonly pendingQuestions: readonly {
    readonly address: string;
    readonly session: string | null;
  }[];
}

/** A message in the store and what became of its wake. */
export interface StoredMessage {
  readonly id: string;
  readonly state: string;
  readonly senderVerification: string;
  readonly wake: string;
}

/**
 * The LEAD of ADDRESS after a transfer, and the one before, which is the same when it led already.
 */
export interface LeadChange {
  readonly address: string;
  readonly harness: Harness;
  readonly lead: string;
  readonly previous: string;
}

export interface Coordination {
  sessionList: () => SessionList;
  /** Whether each session of ADDRESSES has its conversation and runs, with its work items. */
  sessionCheck: (roles: readonly string[]) => Promise<SessionCheckReport>;
  /** Join a conversation to its role for its launch, also when it is a member. */
  joinSession: (
    session: Pick<SessionEntry, "conversation" | "address" | "harness">,
  ) => Promise<Work & { readonly name: string }>;
  /** Make the session of HARNESS the lead of each of ADDRESSES, or of none. */
  transferLead: (roles: readonly string[], harness: Harness) => Promise<readonly LeadChange[]>;
  /** Move the Codex session NAME to the conversation that a proven reset started. */
  rebindSession: (reset: { name: string; from: string; to: string }) => Promise<void>;
  /** Store a message to SESSION once for each KEY, and wake the session. */
  sendMessage: (message: { session: string; key: string; body: string }) => Promise<StoredMessage>;
  store: () => CoordinationStore;
  wakesPaused: () => boolean;
  /** Pause the wakes, or resume them and wake the sessions whose messages wait. */
  setWakesPaused: (paused: boolean) => Promise<void>;
  /** The absolute path of the extension that identifies and wakes a Pi session. */
  piExtension: () => string;
}
