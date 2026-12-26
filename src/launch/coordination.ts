// What the launch layer needs of the crews, messages and work of one root. The commands supply it, so
// that this layer imports no store. Every call reads anew and acts as the operator.
import type { Harness } from "../registry/schema.ts";

/** A problem or warning of the crew check. */
interface CrewProblem {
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

/** The directories of a crew's sessions. */
interface Directories {
  /** Where the sessions work: the app's directory in its primary checkout. */
  readonly cwd: string;
  /** The directory that groups the Codex conversations: the root or `cwd`. */
  readonly codexNativeCwd: string;
  /** Where a Claude session launches: the root or `cwd`. */
  readonly claudeLaunchCwd: string;
}

export interface CrewEntry extends Directories {
  readonly address: string;
  readonly app: string;
  /** The base of its session names. */
  readonly base: string;
  /** The absolute path of the crew's own instructions, null when there are none. */
  readonly instructions: string | null;
  /** The names of its sessions; the first is the lead. */
  readonly sessions: readonly string[];
}

/** A session. Its conversation identifies it: several sessions share one directory. */
export interface SessionEntry extends Directories {
  /** Unique in the root. It names the tmux window, the Claude title and the Codex thread. */
  readonly name: string;
  /** The address of its crew. */
  readonly crew: string;
  readonly app: string;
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

/** The apps by ID, the crews by address and the sessions by name. */
export interface CrewList {
  readonly revision: number;
  readonly root: string;
  readonly codexControlSocket: string;
  /** The absolute path of each app's instructions, null when the file is missing. */
  readonly apps: Readonly<Record<string, { readonly instructions: string | null }>>;
  readonly crews: Readonly<Record<string, CrewEntry>>;
  readonly sessions: Readonly<Record<string, SessionEntry>>;
}

export interface Work {
  /** The work items the session has, as `APP:WORK_ID`. */
  readonly items: readonly string[];
  /** Those another session took from it since its last start. */
  readonly lost: readonly { readonly item: string; readonly session: string }[];
}

/** What a crew check reads about one session; null is unknown. */
export interface CrewCheckEntry extends Work {
  readonly name: string;
  readonly crew: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly exists: boolean | null;
  readonly running: boolean | null;
  readonly socket: boolean | null;
}

export interface CrewCheckReport {
  readonly ok: boolean;
  readonly revision: number;
  readonly sessions: readonly CrewCheckEntry[];
  readonly problems: readonly CrewProblem[];
  readonly warnings: readonly CrewProblem[];
}

/** What the store holds that needs attention. */
export interface CoordinationStore {
  /** `absent` means that nothing is recorded. */
  readonly status: "available" | "absent" | "unavailable";
  readonly reason?: string;
  /** SESSION asked it, or is null when that session has left. */
  readonly pendingQuestions: readonly { readonly crew: string; readonly session: string | null }[];
  readonly unread: readonly { readonly to: string }[];
  /** The Claude sessions whose wake server runs code that is no longer installed. */
  readonly staleServers: readonly { readonly session: string }[];
}

/** A message in the store and what became of its wake. */
export interface StoredMessage {
  readonly id: string;
  readonly state: string;
  readonly senderVerification: string;
  readonly wake: string;
}

/** An app with work. REASON says why it could not be read, and MAIN is its default branch's commit. */
export interface WorkApp {
  readonly app: string;
  readonly checkout: string;
  readonly reason: string | null;
  readonly main: string | null;
}

/** An open work item. SESSION is the one that has it. */
export interface WorkItem {
  readonly id: string;
  readonly app: string;
  readonly title: string;
  readonly milestone: string;
  readonly blocked: boolean;
  readonly session: string | null;
}

export interface WorkList {
  readonly apps: readonly WorkApp[];
  readonly items: readonly WorkItem[];
  /** Whether the store, which has the progress of the items, could be read. */
  readonly storeRead: boolean;
}

/** The LEAD of CREW after a transfer, and the one before, which is the same when it led already. */
export interface LeadChange {
  readonly crew: string;
  readonly harness: Harness;
  readonly lead: string;
  readonly previous: string;
}

export interface Coordination {
  crewList: () => CrewList;
  /** Whether each session of CREWS has its conversation and runs, with its work items. */
  crewCheck: (crews: readonly string[]) => Promise<CrewCheckReport>;
  /** Join a conversation to its crew for its launch, also when it is a member. */
  joinCrew: (
    session: Pick<SessionEntry, "conversation" | "crew" | "harness">,
  ) => Promise<Work & { readonly name: string }>;
  /** Make the session of HARNESS the lead of each of CREWS, or of none. */
  transferLead: (crews: readonly string[], harness: Harness) => Promise<readonly LeadChange[]>;
  /** Move the Codex session NAME to the conversation that a proven reset started. */
  rebindSession: (reset: { name: string; from: string; to: string }) => Promise<void>;
  /** Store a message to SESSION once for each KEY, and wake the session. */
  sendMessage: (message: { session: string; key: string; body: string }) => Promise<StoredMessage>;
  store: () => CoordinationStore;
  wakesPaused: () => boolean;
  /** Pause the wakes, or resume them and wake the sessions whose messages wait. */
  setWakesPaused: (paused: boolean) => Promise<void>;
  workList: () => WorkList;
  /** The absolute path of the extension that identifies and wakes a Pi session. */
  piExtension: () => string;
}
