// What every work verb runs against: the root's layout, its projects and the caller's directory.
import type { GitRunner } from "../core/git.ts";
import type { StoreServiceContext } from "../store/context.ts";
import type { Project } from "./projects.ts";

/** The clock a CI wait reads and sleeps on; tests replace it. */
export interface CiClock {
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

export interface WorkContext extends StoreServiceContext {
  /** Local Git reads; fetches and pushes use a network-capable runner. */
  readonly git: GitRunner;
  readonly projects: readonly Project[];
  /** The caller's working directory: it selects a bare work ID's project. */
  readonly cwd: string;
  /** The clock of the CI wait of `work close`; the system clock by default. */
  readonly ciClock?: CiClock;
}
