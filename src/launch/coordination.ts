// What the launch layer needs of the roles, messages and work of one root. The commands supply it,
// so that this layer imports no store. Every call reads anew, and all but `sendAsCaller`,
// `itemAddress` and `giveItem` act as the operator.
import type { ControlSocket } from "../adapters/shared/endpoints.ts";
import type { Harness } from "../registry/schema.ts";
import type { Sleep } from "./types.ts";

/** The work item that `session start --work` gives to a one-off session of its own. */
export interface ItemStart {
  /** The role that owns it. */
  readonly address: string;
  readonly harness: Harness;
  /** `PROJECT:WORK_ID`. */
  readonly item: string;
  /** Take it from a session that runs. */
  readonly reassign: boolean;
}

/** The process that is proven to run a conversation. */
export interface FrontendProof {
  readonly conversation: string;
  readonly cwd: string;
  readonly pid: number;
  readonly startTime: string;
}

export interface RoleEntry {
  readonly address: string;
  /** Where its sessions work: the project's directory in its primary checkout. */
  readonly cwd: string;
  readonly project: string;
  /** The title of its sessions, unique in the root but for a project named like another's role. */
  readonly base: string;
  /** The absolute path of the role's own instructions, null when there are none. */
  readonly instructions: string | null;
  /** The names of its sessions; the first is the lead. */
  readonly sessions: readonly string[];
}

/** A session. Its conversation identifies it: several sessions share one directory. */
export interface SessionEntry {
  /** The key of the session, unique in the root. No text shows it. */
  readonly name: string;
  /** What its harness and its tmux window call it: the base of its role. */
  readonly title: string;
  /** The address of its role. */
  readonly address: string;
  /** Where it works: that of its role. */
  readonly cwd: string;
  readonly project: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
  /** The conversations this one was cleared from, oldest first. */
  readonly clearedFrom: readonly string[];
  /** The Codex conversations this one was reset from, oldest first. */
  readonly codexResetFrom: readonly string[];
  /**
   * The proof of a running Pi session, whose command line does not prove it, or what connects a Vibe or Pi
   * Roam session to the wake service.
   */
  readonly frontend: FrontendProof | null;
}

/** The projects by ID, the roles by address and the sessions by name. */
export interface SessionList {
  readonly revision: number;
  /** Where Claude sessions launch and Codex conversations are saved, which their apps group by. */
  readonly root: string;
  readonly codexControlSocket: ControlSocket;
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
  readonly sessions: readonly SessionCheckEntry[];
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
 * The LEAD of ADDRESS after a change, and the one before, which is the same when it led already.
 */
export interface LeadChange {
  readonly address: string;
  readonly harness: Harness;
  readonly lead: string;
  readonly previous: string;
  readonly previousHarness: Harness;
}

export interface Coordination {
  sessionList: () => SessionList;
  /** Whether each session of ADDRESSES has its conversation and runs, with its work items. */
  sessionCheck: (roles: readonly string[]) => Promise<SessionCheckReport>;
  /** The address of the next one-off task of the role ADDRESS; the caller holds the lifecycle lock. */
  nextTask: (address: string) => Promise<string>;
  /** The address of the one-off session for an item, or the refusal of its start, for the caller. */
  itemAddress: (start: ItemStart) => Promise<string>;
  /**
   * Assign the item to its one-off session as the caller, with the message ID that tells the session, and
   * wake it. Again for a session that has the item, it sends only what an earlier call did not. It throws
   * only when nothing was stored. SLEEP is its wait before it wakes the session again.
   */
  giveItem: (
    start: ItemStart,
    sleep: Sleep,
  ) => Promise<{
    readonly id: string;
    /** Why the assignment is not shared with other clones, or null. */
    readonly unshared: string | null;
    /** Why the session was not woken for the message, or null. */
    readonly unwoken: string | null;
    readonly warnings: readonly { readonly code: string; readonly message: string }[];
  }>;
  /** The names of the one-off sessions that had the item that they were started for and lost it. */
  itemLosers: () => Promise<readonly string[]>;
  /** Join a conversation to its role for its launch, also when it is a member. */
  joinSession: (
    session: Pick<SessionEntry, "conversation" | "address" | "harness">,
  ) => Promise<Work & { readonly name: string }>;
  /** Make the session of HARNESS the lead of each of ADDRESSES, or of none. */
  setLead: (roles: readonly string[], harness: Harness) => Promise<readonly LeadChange[]>;
  /**
   * Move each of the stopped Vibe sessions NAMES to the conversation that the last `/clear` in it started,
   * and return whether there was one.
   */
  followClears: (names: readonly string[]) => boolean;
  /** Move the Codex session NAME to the conversation that a proven reset started. */
  rebindSession: (reset: { name: string; from: string; to: string }) => Promise<void>;
  /** Store a message to SESSION once for each KEY, and wake the session. */
  sendMessage: (message: { session: string; key: string; body: string }) => Promise<StoredMessage>;
  /**
   * Store the message ID to SESSION as the session or the operator that runs the command, and wake
   * SESSION. BODY gets whether SESSION can answer the sender.
   */
  sendAsCaller: (message: {
    id: string;
    session: string;
    body: (answerable: boolean) => string;
  }) => Promise<void>;
  /** Whether the message ID is closed. One that was never sent is not. */
  messageClosed: (id: string) => Promise<boolean>;
  /** Remove a session that has stopped from its role, unless its name now has another. */
  removeStopped: (session: SessionEntry) => Promise<void>;
  /** Wake SESSION, when it runs, for the messages that wait. With AGAIN also for those of an earlier wake. */
  wakeSession: (session: Pick<SessionEntry, "address" | "name">, again: boolean) => Promise<void>;
  store: () => CoordinationStore;
  wakesPaused: () => boolean;
  /** Pause the wakes, or resume them and wake the sessions whose messages wait. */
  setWakesPaused: (paused: boolean) => Promise<void>;
  /** The absolute path of the extension that identifies and wakes a Pi session. */
  piExtension: () => string;
}
