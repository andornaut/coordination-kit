// Shapes shared across Workspace Kit modules.

export type Harness = "claude" | "codex";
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
  path: string | null;
  /** The app's short name, which names its sessions. */
  short: string;
  /** The app's default branch, the base of a new role branch. */
  branch: string;
  /** The absolute path of the app brief, `null` when the file is missing or no brief root applies. */
  brief: string | null;
}

export interface RoleEntry {
  address: string;
  app: string;
  /** The short name of the role's app. */
  short: string;
  role: string | null;
  harness: Harness;
  conversations: Record<Harness, string | null>;
  worktree: string;
  cwd: string;
  /**
   * The absolute path of the declared role's own brief, `null` when the file is missing or the
   * app declares no roles.
   */
  roleBrief: string | null;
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
  handoffsDir: string;
}

/** `tmux` in workspace-kit.json, resolved: the namespace is a valid tmux name. */
export interface TmuxSettings {
  namespace: string;
}

/** `claude` in workspace-kit.json, resolved. */
export interface ClaudeSettings {
  remoteControl: boolean;
  remoteControlTitlePrefix: string | undefined;
}

/** The resolved tmux and Claude settings that shape sessions; see readWorkspaceSettings. */
export interface SessionSettings {
  tmux: TmuxSettings;
  claude: ClaudeSettings;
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
  harness?: string;
  id?: string | null | undefined;
  remoteRequested?: boolean;
  unreadable?: string;
  cwd?: string;
  /** A `coordination-kit wake channel` below a Claude frontend. */
  channel?: true;
  /** A wake channel's start time in epoch milliseconds, when it can be read. */
  startedAt?: number;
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
  frontends: ProcessInfo[];
}

export type SessionState = "live" | "dead" | "missing" | "blocked" | "unbound";

export interface Brief {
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
  worktree: string;
  tmuxSession?: string;
  name?: string;
  /** Claude only: launch with `--remote-control`. Codex sessions omit it. */
  remoteControl?: boolean;
  /** Claude only: the Remote Control title when a prefix is set. */
  remoteControlTitle?: string;
  state?: SessionState;
  reason?: string;
  remoteRequested?: boolean;
  missingMarkers?: boolean;
  pane?: string;
  shell?: boolean;
  marker?: string;
  create?: boolean;
  /** False for a fresh handoff target that Coordination Kit has not registered yet. */
  registered?: false;
  channelConfig?: string;
  channelServer?: string;
  action?: string;
  brief?: Brief | null;
  orientation?: Orientation;
  observedState?: string;
  roleCheck?: unknown;
}

/** A parsed command line. */
export interface Request {
  command: string;
  help: boolean;
  addresses: string[];
  root: string | undefined;
  harness: string | undefined;
  /** Prepare a held handoff target: send no brief and leave the runner and wakes alone. */
  held: boolean;
  send: boolean;
  newConversation: boolean;
  handoffMarker: string | undefined;
}

/** The fields Workspace Kit reads from `coordination-kit role check`. */
export interface RoleCheckReport {
  ok: boolean;
  revision: number;
  roles: { address: string; ok: boolean; problem: string | null; [field: string]: unknown }[];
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

/** The file system and Git facts role worktree creation needs. */
export interface WorktreePort {
  exists: (path: string) => boolean;
  /** Run `git ARGS`. */
  git: (args: string[]) => ProcessResult;
}

/** `set` when Workspace Kit set a Codex thread's name, `unchanged` when the thread had it. */
export type NameStatus = "set" | "unchanged";

/** Give the Codex thread THREAD-ID the name NAME through the control socket at SOCKET. */
export type CodexThreadNamePort = (
  socket: string,
  threadId: string,
  name: string,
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
  /** Create missing role worktrees in `start`; see ensureWorktree. */
  worktrees?: WorktreePort;
  /** Name the Codex threads `start` launches or keeps; see nameCodexThread. */
  codexThreadName?: CodexThreadNamePort;
  /** Launch the sessions `start` selected; see launchSessions. */
  launchSessions?: (
    ports: Ports,
    request: Request,
    expectedRevision?: number,
  ) => Promise<Session[]>;
}
