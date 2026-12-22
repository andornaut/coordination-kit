// Shapes shared across Workspace Kit modules.

import type { Problem, ProblemCode } from "./problems.ts";

export type Harness = "claude" | "codex" | "mistral";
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
  app: string;
  /** The app's short name, which names sessions of its declared roles. */
  short: string;
  /**
   * The absolute path of the app instructions, `null` when the file is missing or no instructions
   * root applies.
   */
  instructions: string | null;
}

export interface MistralSessionProof {
  nativeId: string;
  cwd: string;
  pid: number;
  startTime: string;
}

export interface RoleEntry {
  address: string;
  app: string;
  /** The short name of the role's app. */
  short: string;
  role: string | null;
  harness: Harness;
  conversations: Record<Harness, string | null>;
  /** The Claude conversations the role's binding was cleared from with `/clear`, oldest first. */
  clearedFrom: string[];
  /** The prior Codex conversations accepted by native reset, oldest first. */
  codexResetFrom?: string[];
  /** Current native Vibe hook evidence reported by Coordination Kit. */
  mistralSession: MistralSessionProof | null;
  /** The role's working directory: its app's directory in the app's primary checkout. */
  cwd: string;
  /** The native Codex conversation directory allowed by the Coordination Kit adapter. */
  codexNativeCwd?: string;
  /** Where a Claude session of the role launches: the root or `cwd`. */
  claudeLaunchCwd: string;
  /**
   * The absolute path of the declared role's own role instructions, `null` when the file is
   * missing or the app declares no roles.
   */
  roleInstructions: string | null;
}

export interface RoleList {
  revision: number;
  root: string;
  stateDir: string;
  codexControlSocket: string | null;
  apps: Record<string, AppEntry>;
  roles: Record<string, RoleEntry>;
}

export interface Layout {
  root: string;
  stateDir: string;
}

/**
 * How a harness launches: `bypass` skips its permission prompts (and the Codex sandbox), `auto`
 * routes them through the harness's automatic review.
 */
export type LaunchMode = "bypass" | "auto";

/** `harnesses.claude` in workspace-kit.json, resolved. */
export interface ClaudeSettings {
  mode: LaunchMode;
  remoteControl: boolean;
}

/** Harnesses with a launch mode and no Remote Control option. */
export interface ModeSettings {
  mode: LaunchMode;
}

/** The resolved settings that shape sessions; see readWorkspaceSettings. */
export interface SessionSettings {
  /** The suffix of the workspace's harness tmux sessions. */
  tmuxSessionSuffix: string;
  claude: ClaudeSettings;
  codex: ModeSettings;
  mistral: ModeSettings;
}

/** workspace-kit.json with every default applied. */
export interface WorkspaceSettings extends SessionSettings {
  /** Whether Workspace Kit starts and stops the workspace's Delivery Kit runner. */
  deliveryManaged: boolean;
  deliveryNotify: string[];
}

/** A frontend or other process from /proc. Identity fields are absent for other processes. */
export interface ProcessInfo {
  pid?: number;
  ppid?: number;
  /** Linux process start ticks, observed for the Vibe frontend. */
  startTime?: string;
  harness?: string;
  id?: string | null | undefined;
  remoteRequested?: boolean;
  /** The launch mode the command line requests, null when it requests no known mode. */
  mode?: LaunchMode | null;
  threadTitleConfigured?: true;
  unreadable?: string;
  cwd?: string;
}

export interface Pane {
  pane: string;
  session: string;
  name: string;
  dead?: boolean;
  shell?: boolean;
  role?: string | null | undefined;
  harness?: string | null | undefined;
  id?: string | null | undefined;
  marker?: string;
  title?: string;
  frontends: ProcessInfo[];
}

export type SessionState = "live" | "dead" | "missing" | "blocked" | "unbound";

/** A role's startup instructions file and the SHA-256 of its text. */
export interface StartupInstructions {
  path: string;
  hash: string;
}

export interface Orientation {
  id: string;
  state: string;
  senderVerification?: string;
  wake?: string;
  handling?: string;
  reason?: string;
  nextAction?: string;
}

/** One planned or observed session of a registered role. */
export interface Session {
  role: string;
  appId?: string | null;
  effectiveHarness?: Harness;
  harness: Harness;
  id: string | null;
  cwd: string;
  /** Claude only: the directory the session launches in before it moves to `cwd`, when it differs. */
  launchCwd?: string;
  /** Why a held Claude handoff target launches in its checkout instead of its launch directory. */
  launchReason?: string;
  tmuxSession?: string;
  /** The tmux window name. */
  name?: string;
  /** The Claude launch title or the Codex thread name: the tmux window name. */
  title?: string;
  /** Claude only: launch with `--remote-control`. Codex sessions omit it. */
  remoteControl?: boolean;
  /** Claude only, with `remoteControl`: the Remote Control title, which is the title. */
  remoteControlTitle?: string;
  /** The configured launch mode of the session's harness. */
  mode: LaunchMode;
  state?: SessionState;
  reason?: string;
  /** The problem code of a blocked session, when it has its own. */
  problemCode?: ProblemCode;
  remoteRequested?: boolean;
  /** Live only: the launch mode the frontend's command line requests, null for none known. */
  requestedMode?: LaunchMode | null;
  threadTitleConfigured?: true;
  hookReason?: string;
  groupingStatus?: "unchanged" | "set" | "deferred" | "failed";
  groupingReason?: string;
  group?: Group;
  /** The last regroup of the conversation. */
  regroup?: LastRegroup;
  missingMarkers?: boolean;
  pane?: string;
  /** The process of a session verified in its checkout or launch directory. */
  frontendPid?: number;
  /** The directory of that process. */
  frontendCwd?: string;
  shell?: boolean;
  marker?: string;
  create?: boolean;
  /** False for a fresh handoff target that Coordination Kit has not registered yet. */
  registered?: boolean;
  channelConfig?: string;
  channelServer?: string;
  /** The `--settings` file of a session with a `launchCwd`. */
  settingsFile?: string;
  action?: string;
  /** The delivery of the handoff prompt was requested on a held target launch. */
  initialPrompt?: "requested";
  instructions?: StartupInstructions | null;
  orientation?: Orientation;
  observedState?: string;
  roleCheck?: unknown;
}

/**
 * The group of a session in its native app. `none` is a session without a group: not live, or not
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

/** A parsed command line. */
export interface Request {
  command: string;
  help: boolean;
  addresses: string[];
  /** start and stop: every registered role, instead of ADDRESS. */
  all: boolean;
  root: string | undefined;
  /** The ID of the Coordination Kit handoff whose target sessions the command prepares. */
  handoff: string | undefined;
  send: boolean;
  newConversation: boolean;
  pane?: string;
  /** project-check and project-assign: the exact native Codex project ID. */
  project?: string;
  /** regroup: wait until each session is idle. */
  whenIdle?: boolean;
  /** handoff-open: the explicit target harness. */
  harness?: Harness;
}

/** A Coordination Kit handoff: its ID, state, target harness and roles. */
export interface Handoff {
  id: string;
  state: "preparing" | "sent" | "completed";
  to: Harness;
  roles: string[];
  /** Exact accepted conversation IDs, present for completed Codex handoffs. */
  targets?: Record<string, string>;
}

/**
 * A request with its handoff read from Coordination Kit. With a handoff, the sessions are its
 * held targets until completion, with no runner or wake change. A completed Codex handoff
 * permits relaunch of its exact accepted targets.
 */
export type ResolvedRequest = Omit<Request, "handoff" | "help"> & { handoff: Handoff | null };

/** The fields Workspace Kit reads from `coordination-kit role check`. */
export interface RoleCheckReport {
  ok: boolean;
  revision: number;
  roles: { address: string; [field: string]: unknown }[];
  /** At most one problem per failing role, with its address as `subject`. */
  problems: Problem[];
  warnings: Problem[];
  [field: string]: unknown;
}

/** The outcome of `coordination-kit role check`: whether it passed and its printed JSON. */
export interface RoleCheckResult {
  passed: boolean;
  report: RoleCheckReport;
}

export interface WakeControl {
  paused: (() => boolean) | undefined;
  set: ((paused: boolean) => void | Promise<void>) | undefined;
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
  readFile?: (path: string, encoding: "utf8") => string;
  readWorkspaceSettings?: (root: string) => WorkspaceSettings;
  processes?: () => ProcessInfo[];
  panes?: (all: ProcessInfo[]) => Pane[];
  tmux?: Tmux;
  wakePaused?: () => boolean;
  setWakePaused?: (paused: boolean) => void | Promise<void>;
  pendingRoles?: (ports: Ports, root: string) => Set<string>;
  startupWait?: Sleep;
  sleep?: Sleep;
  now?: () => number;
  /** Name the Codex threads `start` launches or keeps; see nameCodexThread. */
  codexThreadName?: CodexThreadNamePort;
  codexThreadGrouping?: (
    socket: string,
    target: { threadId: string; cwd: string; nativeCwd: string },
    verifyBinding: () => void,
  ) => Promise<"unchanged" | "set" | "deferred">;
  /** Read where a Codex thread is, without a change. */
  codexThreadGroup?: (
    socket: string,
    target: { threadId: string; cwd: string; nativeCwd: string },
  ) => Promise<{ directory: string; idle: boolean }>;
  /** This process, whose ancestors show which session runs the command. */
  pid?: number;
  /** Launch the sessions `start` selected; see launchSessions. */
  launchSessions?: (
    ports: Ports,
    request: ResolvedRequest,
    expectedRevision?: number,
  ) => Promise<Session[]>;
}
