// Shapes shared across the modules of the launch layer.
import type { ModelConfig } from "../core/configuration/launch.ts";
import type { Harness } from "../registry/schema.ts";
import type { Coordination, Work } from "./coordination.ts";
import type { ProblemCode } from "./problems.ts";

export type Env = Record<string, string | undefined>;

/** What a child process run returns: spawnSync's result, or a test double of it. */
export interface ProcessResult {
  readonly status: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: Error | undefined;
}

/** Run the workspace's Delivery Kit CLI with ARGS. */
export type DkPort = (args: string[], env?: Env) => ProcessResult;

/** A Codex conversation, its working directory and the workspace root, which groups it. */
export interface CodexTarget {
  threadId: string;
  cwd: string;
  root: string;
  /** The folders that the workspace, or a project that moved to it, left, which can still exist. */
  earlierRoots: readonly string[];
}

/** Where a Codex thread is, and whether it is idle, is not loaded or waits for the user. */
export interface CodexThreadState {
  directory: string;
  idle: boolean;
  unloaded?: boolean;
  waitsForAnswer?: boolean;
}

export interface Layout {
  root: string;
  stateDir: string;
}

/**
 * How a harness launches: `bypass` skips its permission prompts (and the Codex sandbox), `auto`
 * routes them through the harness's automatic review.
 */
export type PermissionMode = "bypass" | "auto";

/** The resolved settings that shape sessions; see readWorkspaceSettings. */
export interface SessionSettings {
  /** The suffix of the workspace's harness tmux sessions, or null for none. */
  tmuxSessionSuffix: string | null;
  /** The permission mode of every harness that has permission prompts; see harnessMode. */
  mode: PermissionMode;
  /** The configuration file that sets the value, or null for the kit's default. */
  sources: { mode: string | null; remoteControl: string | null };
  claude: ModelConfig & { remoteControl: boolean };
  codex: ModelConfig;
  grok: ModelConfig;
  pi: ModelConfig;
  /** SERVER is the name of the server that runs the Pi Roam sessions. */
  "pi-roam": ModelConfig & { server: string };
  vibe: ModelConfig;
}

/** The settings of a root with every default applied. */
export interface WorkspaceSettings extends SessionSettings {
  /** Whether the commands start and stop the root's Delivery Kit runner. */
  deliveryManaged: boolean;
  deliveryNotify: string[];
  /** The folders below which the user trusts every directory, by real path. */
  trustedParents: readonly string[];
  /** Whether a start first updates the harnesses that it launches. */
  autoUpdate: boolean;
}

/** A frontend or other process of the process table. Identity fields are absent for other processes. */
export interface ProcessInfo {
  pid?: number;
  ppid?: number;
  /** The start time of a frontend, which tells it from a later process with its PID. */
  startTime?: string;
  harness?: string;
  conversation?: string | null | undefined;
  remoteRequested?: boolean;
  /** The permission mode the command line requests, null when it requests no known mode. */
  mode?: PermissionMode | null;
  threadTitleConfigured?: true;
  unreadable?: string;
  cwd?: string;
}

export interface Pane {
  pane: string;
  tmuxSession: string;
  window: string;
  dead?: boolean;
  shell?: boolean;
  /** The markers that a launch set: the session's name, harness and conversation. */
  name?: string | null | undefined;
  harness?: string | null | undefined;
  conversation?: string | null | undefined;
  marker?: string;
  title?: string;
  frontends: ProcessInfo[];
}

/** Reports show `dead`, which left a pane, and `missing` as `stopped`; see reportedSession. */
export type SessionState = "live" | "dead" | "missing" | "blocked";

/** A session's startup instructions file and the SHA-256 of its text. */
export interface StartupInstructions {
  path: string;
  hash: string;
}

/** The message that carries a session's startup instructions, as `msg send` reported it. */
export interface StartupMessage {
  id: string;
  state: string;
  senderVerification?: string;
  wake?: string;
  reason?: string;
}

/** One planned or observed session. */
export interface Session {
  name: string;
  /** What its harness and its tmux window call it. */
  title: string;
  address: string;
  lead: boolean;
  harness: Harness;
  conversation: string;
  cwd: string;
  /**
   * Claude only: the directory the session launches in before it moves to `cwd`, when it differs.
   */
  launchCwd?: string;
  /** Absent for a Pi Roam session, which has no terminal. */
  tmuxSession?: string;
  /** The Pi Roam server that has the session. */
  server?: string;
  /** The workspace's own tmux session, when the pane is in another one. */
  moveTo?: string;
  /** Claude only: launch with `--remote-control`. Codex sessions omit it. */
  remoteControl?: boolean;
  /** The permission mode that the settings give the session's harness. */
  mode: PermissionMode;
  state?: SessionState;
  reason?: string;
  /** Whether a live Claude, Codex, Grok, Vibe or Pi Roam session waits for the answer of the user. */
  waitsForAnswer?: boolean;
  /** The problem code of a blocked session, when it has its own. */
  problemCode?: ProblemCode;
  remoteRequested?: boolean;
  /** Live only: the permission mode the frontend's command line requests, null for none known. */
  requestedMode?: PermissionMode | null;
  threadTitleConfigured?: true;
  hookReason?: string;
  group?: Group;
  /** The last regroup of the conversation. */
  regroup?: LastRegroup;
  missingMarkers?: boolean;
  pane?: string;
  /** The process of a session verified in its working directory or on its way there. */
  frontendPid?: number;
  /** Its start time, which tells it from a later process with its PID. */
  frontendStartTime?: string | undefined;
  /** The directory of that process. */
  frontendCwd?: string;
  /**
   * The only process whose command line names a conversation of the session, or for Pi the one that
   * is proven or runs in the session's own pane. It is enough to end the session, and not to type a
   * command.
   */
  owner?: { pid: number; startTime: string; pane?: string };
  shell?: boolean;
  marker?: string;
  create?: boolean;
  /** The model of a new conversation. Pi Roam has it from the creation. */
  model?: string;
  /** The reasoning effort that the launch asks for. Pi Roam has it from the creation. */
  effort?: string;
  channelConfig?: string;
  /** Coordination Kit's extension for a Pi session. */
  extension?: string;
  /** Vibe and Grok only: what starts it with the kit's process for its wakes, before its own command line. */
  relay?: string[];
  /** Grok only: the socket of the leader that its window has alone; see leaderSocket. */
  leader?: string;
  /** Grok only: what every conversation of its window is told. */
  rules?: string;
  /** Vibe and Grok only: the user agreed that it trusts `cwd`. */
  trusted?: boolean;
  /** Vibe and Grok only: whether that process connects it to the wake service. */
  connected?: boolean;
  /** The file of a Pi conversation that Pi has for another directory only, from which it goes on. */
  forkFrom?: string;
  /** Whether a turn runs in a Pi Roam session, or kept a launched Codex session from its group. */
  busy?: boolean;
  /** Claude only: the `--settings` file of the launch. */
  settingsFile?: string;
  /** The work items at the launch. */
  work?: Work;
  action?: string;
  instructions?: StartupInstructions | null;
  startupMessage?: StartupMessage;
}

/**
 * The group of a session in the Claude or Codex app. `none` is a session without a group: not live,
 * or not configured for one.
 */
export interface Group {
  state: "verified" | "unverified" | "none" | "unsupported";
  /** The directory that decides the group, null when it is not known. */
  directory: string | null;
  reason?: string;
}

/** `busy` marks a session that was skipped only because a turn runs. */
export interface Regrouped {
  busy?: true;
  action: "regrouped" | "unchanged" | "skipped" | "failed" | "scheduled";
  reason?: string;
  group: Group;
}

/** The last regroup of a conversation, as status shows it. */
export interface LastRegroup {
  at: string;
  action: string;
  reason?: string;
}

/** The outcome of one session of `start`. */
export interface StartResult extends Pick<
  Session,
  | "action"
  | "address"
  | "group"
  | "harness"
  | "hookReason"
  | "launchCwd"
  | "name"
  | "pane"
  | "problemCode"
  | "reason"
  | "regroup"
  | "server"
  | "startupMessage"
  | "tmuxSession"
  | "work"
> {
  state: string;
  /** Whether start created the conversation, also when an earlier start left it unfinished. */
  created: boolean;
  /** A turn kept the session from being regrouped. */
  busy?: true;
  /** The ID of the message with its one-off task or work item. */
  task?: string;
  /** The `PROJECT:WORK_ID` item that the start gave it. */
  item?: string;
  /** The outcome of the channels prompt. Only a session that has it can be typed in. */
  prompt?: string;
  /** The Codex thread name outcome, `failed` with `nameReason`. */
  nameStatus?: NameStatus | "failed";
  nameReason?: string;
}

/** The sessions that a command acts on: with neither ADDRESSES nor NAMES, every one. */
export interface Selection {
  /** Role addresses, and projects, which mean all their roles. */
  addresses: string[];
  names: string[];
  /** Keep only the sessions of one harness. */
  harness?: Harness;
}

/** What a command of the root at ROOT acts on. */
export interface Request extends Selection {
  root: string;
}

/** `start` also creates the session of its harness in each role that has none. */
export interface StartRequest extends Request {
  /** The directories that the user agrees to trust. */
  trust: string[];
  /** The model and effort of the sessions that the start creates, before the settings. */
  choice?: ModelConfig;
  /**
   * A one-off task. The start gives it an address of its own below the one role of ADDRESSES, and
   * creates its session of HARNESS there.
   */
  task?: string;
  /**
   * The `PROJECT:WORK_ID` item for a one-off session of HARNESS, whose address is below the one role of
   * ADDRESSES. REASSIGN takes it from a session that runs.
   */
  work?: { item: string; reassign: boolean };
  /** Make the sessions of HARNESS that are live the leads of their roles. */
  lead?: boolean;
}

export interface ObserveRequest {
  root: string;
  /** The ID of the tmux pane. */
  pane: string;
}

export interface StopRequest extends Request {
  /** Select every session, and with them the wakes and the delivery runner. */
  all: boolean;
  /** Do not wait until each session is idle, and interrupt a running turn. */
  now: boolean;
}

/** `set` when the call set a Codex thread's name, `unchanged` when the thread had it. */
export type NameStatus = "set" | "unchanged";

/** Give the Codex thread THREAD-ID the name NAME through the control socket at SOCKET. */
export type CodexThreadNamePort = (
  socket: string,
  threadId: string,
  name: string,
  verify?: boolean,
) => Promise<NameStatus>;

/** A request to the socket of Coordination Kit's plugin in a Pi Roam server. */
export type RoamRequest =
  /** PROJECT-FOLDER is that of a project that the request makes, FOLDER that of the session. */
  | {
      op: "create";
      project: string;
      projectFolder: string;
      folder: string;
      name: string;
      model?: string;
      thinking?: string;
    }
  /** FOLDER is that of the project. */
  | { op: "defaults"; project: string; folder: string; model?: string; thinking?: string }
  /** The workspace moved from FROM to FOLDER, or its name changed in FOLDER. */
  | { op: "project"; project: string; folder: string; from: string }
  | { op: "list"; sessions: string[] }
  | { op: "name"; session: string; name: string }
  | { op: "move"; session: string; folder: string }
  /** With IFIDLE the server leaves a session alone that works. */
  | { op: "archive"; session: string; ifIdle?: boolean }
  | { op: "restore"; session: string };

export type Tmux = (args: string[]) => string;
export type Sleep = (ms: number) => Promise<unknown>;

/**
 * What a command reaches outside the root's roles. For each one that is absent it uses the real
 * process, file system, tmux and Delivery Kit CLI.
 */
export interface SystemPorts {
  dk?: DkPort;
  /** The environment of the caller, which can name its session. */
  env?: Env;
  /** The CLI file that runs. */
  entry?: string;
  processes?: () => ProcessInfo[];
  panes?: (all: ProcessInfo[]) => Pane[];
  tmux?: Tmux;
  sleep?: Sleep;
  /**
   * How many seconds to wait for a lock: that of a scheduled stop, that of the commands that change
   * sessions, before an update, and that of the update of a harness.
   */
  lockWaits?: { end?: number; lifecycle?: number; update?: number };
  now?: () => number;
  /** Tell the user LINE while the command waits. */
  notice?: (line: string) => void;
  /** Name the Codex threads `start` launches or keeps; see nameCodexThread. */
  codexThreadName?: CodexThreadNamePort;
  codexThreadGrouping?: (
    socket: string,
    target: CodexTarget,
    verifyBinding: () => Promise<void>,
  ) => Promise<"unchanged" | "set" | "deferred">;
  /** Set the model and effort of the later turns of a Codex thread. */
  codexThreadModel?: (socket: string, threadId: string, choice: ModelConfig) => Promise<void>;
  /** Archive a Codex conversation; see archiveThread. */
  codexThreadArchive?: (socket: string, threadId: string) => Promise<void>;
  /** Read where a Codex thread is and what it does; see readCodexThreadGroup. */
  codexThreadGroup?: (socket: string, target: CodexTarget) => Promise<CodexThreadState>;
  /** This process, whose ancestors show which session runs the command. */
  pid?: number;
  /** Start the Codex app server unless it runs; see startCodexServer. */
  codexServerStart?: (env: Env) => void;
  /** Archive conversations of Vibe; see archiveVibe. */
  vibeArchive?: (env: Env, conversations: readonly string[]) => Promise<void>;
  /** Create a Codex conversation; see startCodexThread. */
  codexThreadStart?: (
    socket: string,
    cwd: string,
    name: string,
    choice: ModelConfig,
  ) => Promise<string>;
  /** Whether Codex trusts a directory; see readTrust. */
  codexTrust?: (socket: string, directory: string, grant: boolean) => Promise<boolean>;
  /** Ask the user a question at the terminal. Undefined when there is none. */
  ask?: ((question: string) => Promise<string>) | undefined;
  /** Interrupt the running turn of a Codex conversation; see interruptCodexTurn. */
  codexInterrupt?: (socket: string, conversation: string) => Promise<boolean>;
  /** Whether a Codex conversation runs a turn; see readBusy. */
  codexBusy?: (socket: string) => Promise<boolean>;
  /** Update a harness; see updateHarness. */
  updateHarness?: (harness: Harness, env: Env) => Promise<void>;
  /** Ask a Pi Roam server; see askPiRoam. */
  piRoam?: (server: string, request: RoamRequest, ms?: number) => unknown;
  /** Start a Pi Roam server unless it runs; see startPiRoam. */
  piRoamStart?: (server: string, env: Env) => void;
  /** Send a signal to a process. */
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
}

/** The collaborators of a command. */
export interface Ports extends SystemPorts {
  coordination: Coordination;
}
