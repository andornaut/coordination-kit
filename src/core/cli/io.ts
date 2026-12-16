// Shared command contract: exit codes, process I/O, handler shape and coordinator root lookup.
export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;
/** `run` refused to start because another runner holds runner.lock or loop.lock. */
export const EXIT_REFUSED = 3;

export interface Io {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** Explicit coordinator for commands whose primary root is a repository. */
  readonly coordinatorRoot?: string;
  /** Selected standalone storage directory outside the target Git checkout. */
  readonly externalRoot?: string;
  /** The dispatcher selected the workspace from a root environment variable. */
  readonly inheritedWorkspaceRoot?: boolean;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
  /**
   * Aborts a long-running seam command. Absent, `review deliver` aborts on SIGTERM to the
   * process.
   */
  readonly signal?: AbortSignal;
}

export type Handler = (io: Io, root: string, args: string[]) => number | Promise<number>;

/**
 * The coordinator root the environment names: a nonempty COORDINATION_KIT_ROOT, else
 * DELIVERY_KIT_ROOT (read as in delivery-kit 4.7.0).
 */
export function coordinatorRoot(env: NodeJS.ProcessEnv): string | undefined {
  return env.COORDINATION_KIT_ROOT || env.DELIVERY_KIT_ROOT;
}
