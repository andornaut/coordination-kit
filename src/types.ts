// Shapes shared across Workspace Kit modules.

import type { Problem, ProblemCode } from "./problems.ts";

export type Harness = "claude" | "codex" | "vibe" | "pi" | "pi-roam";
export type Env = Record<string, string | undefined>;
export type Json = Record<string, unknown>;

/** What a child process run returns: spawnSync's result, or a test double of it. */
export interface ProcessResult {
  readonly status: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: Error | undefined;
}

/** Run the workspace's Coordination Kit CLI with `--root ROOT ARGS`. */
export type CkPort = (root: string, args: string[], env?: Env) => ProcessResult;
/** Run the workspace's Delivery Kit CLI with ARGS. */
export type DkPort = (args: string[], env?: Env) => ProcessResult;

export interface AppEntry {
  /** The absolute path of the app instructions, `null` when the file is missing. */
  instructions: string | null;
}

/** The process that Coordination Kit has proven to run a conversation. */
export interface FrontendProof {
  conversation: string;
  cwd: string;
  pid: number;
  startTime: string;
}

/** The directories of a crew's sessions. */
interface Directories {
  /** Where the sessions work: the app's directory in its primary checkout. */
  cwd: string;
  /** The directory that groups the Codex conversations: the root or `cwd`. */
  codexNativeCwd: string;
  /** Where a Claude session launches: the root or `cwd`. */
  claudeLaunchCwd: string;
}

/** A Codex conversation, its working directory, the directory that groups it and the workspace root. */
export interface CodexTarget {
  threadId: string;
  cwd: string;
  nativeCwd: string;
  root: string;
}

export interface CrewEntry extends Directories {
  address: string;
  app: string;
  /** The base of its session names. */
  base: string;
  /** The absolute path of the crew's own instructions, `null` when there are none. */
  instructions: string | null;
  /** The names of its sessions in joining order; the first is the lead. */
  sessions: string[];
}

/**
 * A session that is a member of a crew. Its conversation identifies it: several sessions share one
 * directory.
 */
export interface SessionEntry extends Directories {
  /** Unique in the workspace. It names the tmux window, the Claude title and the Codex thread. */
  name: string;
  /** The address of its crew. */
  crew: string;
  app: string;
  harness: Harness;
  conversation: string;
  lead: boolean;
  /** The Claude conversations this one was cleared from with `/clear`, oldest first. */
  clearedFrom: string[];
  /** The Codex conversations this one was reset from, oldest first. */
  codexResetFrom: string[];
  /** The proof of a running Vibe or Pi session, whose command line does not prove it. */
  frontend: FrontendProof | null;
}

export interface CrewList {
  revision: number;
  root: string;
  stateDir: string;
  codexControlSocket: string | null;
  apps: Record<string, AppEntry>;
  crews: Record<string, CrewEntry>;
  sessions: Record<string, SessionEntry>;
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
  /** The suffix of the workspace's harness tmux sessions. */
  tmuxSessionSuffix: string;
  /** The permission mode of every harness that has permission prompts; see harnessMode. */
  mode: PermissionMode;
  claude: { remoteControl: boolean };
  /** SERVER is the name of the server that runs the Pi Roam sessions. */
  "pi-roam": { server: string };
}

/** workspace-kit.json with every default applied. */
export interface WorkspaceSettings extends SessionSettings {
  /** How long `stop` waits for a running turn to end. */
  stopTimeoutSeconds: number;
  /** Whether Workspace Kit starts and stops the workspace's Delivery Kit runner. */
  deliveryManaged: boolean;
  deliveryNotify: string[];
}

/** A frontend or other process from /proc. Identity fields are absent for other processes. */
export interface ProcessInfo {
  pid?: number;
  ppid?: number;
  /** Linux process start ticks of a frontend, which tell it from a later process with its PID. */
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
  /** The markers that Workspace Kit set: the session's name, harness and conversation. */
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
  /** What is left to do for a message that was sent. */
  nextAction?: string;
}

/** One planned or observed session. */
export interface Session {
  name: string;
  crew: string;
  lead: boolean;
  harness: Harness;
  conversation: string;
  cwd: string;
  /** Claude only: the directory the session launches in before it moves to `cwd`, when it differs. */
  launchCwd?: string;
  /** Absent for a Pi Roam session, which has no terminal. */
  tmuxSession?: string;
  /** Claude only: launch with `--remote-control`. Codex sessions omit it. */
  remoteControl?: boolean;
  /** The permission mode that the settings give the session's harness. */
  mode: PermissionMode;
  state?: SessionState;
  reason?: string;
  /** Whether a live Claude session shows a question to the user. */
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
   * The only process whose command line names a conversation of the session, or for Pi the one that is
   * proven or runs in the session's own pane. It is enough to end the session, and not to type a command.
   */
  owner?: { pid: number; startTime: string; pane?: string };
  shell?: boolean;
  marker?: string;
  create?: boolean;
  channelConfig?: string;
  /** Coordination Kit's extension for a Pi session. */
  extension?: string;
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
 * The group of a session in the Claude or Codex app. `none` is a session without a group: not live, or not
 * configured for one.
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
  | "crew"
  | "group"
  | "harness"
  | "hookReason"
  | "launchCwd"
  | "name"
  | "pane"
  | "problemCode"
  | "reason"
  | "regroup"
  | "startupMessage"
  | "tmuxSession"
  | "work"
> {
  state: string;
  /** Whether start created the conversation, also when an earlier start left it unfinished. */
  created: boolean;
  /** A turn kept the session from being regrouped. */
  busy?: true;
  /** The outcome of the channels prompt. Only a session that has it can be typed in. */
  prompt?: string;
  /** The Codex thread name outcome, `failed` with `nameReason`. */
  nameStatus?: NameStatus | "failed";
  nameReason?: string;
}

/** A parsed command line. */
export interface Request {
  command: string;
  help: boolean;
  /** The selected crews: crew addresses, and apps, which mean all their crews. */
  addresses: string[];
  /** The selected sessions. */
  names: string[];
  /** Keep only the sessions of one harness. */
  harness?: Harness;
  /** Select every session. */
  all: boolean;
  root: string | undefined;
  format: "text" | "json";
  /** start: the least number of sessions of the harness in each crew. */
  count: number;
  /** stop and restart: interrupt a running turn at once. */
  now: boolean;
  /** regroup: wait until each session is idle. */
  whenIdle: boolean;
  /** Print only the instructions for agents. */
  instructions: boolean;
  /** start: the directories that the user agrees to trust. */
  trust: string[];
  /** init: the checkouts to register. */
  apps: string[];
  /** init: the crews that the one app is to have. */
  crews: string[];
  pane?: string;
}

/** What `start` reads of its request, and `restart` gives it. */
export type StartRequest = Pick<Request, "addresses" | "count" | "harness" | "names" | "trust">;

export interface Work {
  /** The work items the session has, as `APP:WORK_ID`. */
  items: string[];
  /** Those another session took from it since its last start. */
  lost: { item: string; session: string }[];
}

/** What `coordination-kit crew check` reads about one session; null is unknown. */
export interface CrewCheckEntry extends Work {
  name: string;
  crew: string;
  harness: Harness;
  conversation: string;
  exists: boolean | null;
  running: boolean | null;
  socket: boolean | null;
}

/** The fields Workspace Kit reads from `coordination-kit crew check`. */
export interface CrewCheckReport {
  ok: boolean;
  revision: number;
  sessions: CrewCheckEntry[];
  problems: Problem[];
  warnings: Problem[];
  [field: string]: unknown;
}

/** `set` when Workspace Kit set a Codex thread's name, `unchanged` when the thread had it. */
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
  | { op: "create"; project: string; projectFolder: string; folder: string; name: string }
  | { op: "list"; sessions: string[] }
  | { op: "name"; session: string; name: string }
  | { op: "archive" | "restore"; session: string };

export type Tmux = (args: string[]) => string;
export type Sleep = (ms: number) => Promise<unknown>;

/**
 * Injected collaborators. Every member is optional: each command falls back to the
 * real process, file system, tmux and kit CLIs.
 */
export interface Ports {
  ck?: CkPort;
  dk?: DkPort;
  env?: Env;
  output?: (text: string) => void;
  /** Prints to stderr, why an action was not done. */
  errorOutput?: (text: string) => void;
  processes?: () => ProcessInfo[];
  panes?: (all: ProcessInfo[]) => Pane[];
  tmux?: Tmux;
  sleep?: Sleep;
  now?: () => number;
  /** Name the Codex threads `start` launches or keeps; see nameCodexThread. */
  codexThreadName?: CodexThreadNamePort;
  codexThreadGrouping?: (
    socket: string,
    target: CodexTarget,
    verifyBinding: () => void,
  ) => Promise<"unchanged" | "set" | "deferred">;
  /** Read where a Codex thread is and whether it is idle, without a change. */
  codexThreadGroup?: (
    socket: string,
    target: CodexTarget,
  ) => Promise<{ directory: string; idle: boolean }>;
  /** This process, whose ancestors show which session runs the command. */
  pid?: number;
  /** Start the Codex app server unless it runs; see startCodexServer. */
  codexServerStart?: (env: Env) => void;
  /** Create a Codex conversation; see startCodexThread. */
  codexThreadStart?: (socket: string, cwd: string, name: string) => Promise<string>;
  /** Whether Codex trusts a directory; see readTrust. */
  codexTrust?: (socket: string, directory: string, grant: boolean) => Promise<boolean>;
  /** Ask the user a question at the terminal. Undefined when there is none. */
  ask?: ((question: string) => Promise<string>) | undefined;
  /** Interrupt the running turn of a Codex conversation; see interruptCodexTurn. */
  codexInterrupt?: (socket: string, conversation: string) => Promise<boolean>;
  /** Install kit archives at the root; see installKits. */
  installKits?: (root: string, env: Env) => void;
  /** The path of Coordination Kit's extension for a harness; see harnessExtension. */
  harnessExtension?: (root: string, harness: "pi" | "pi-roam") => string;
  /** Ask a Pi Roam server; see askPiRoam. */
  piRoam?: (server: string, request: RoamRequest) => unknown;
  /** Start a Pi Roam server unless it runs; see startPiRoam. */
  piRoamStart?: (server: string, env: Env) => void;
  /** Send a signal to a process. */
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
}
