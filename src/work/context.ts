// What every work verb runs against: the root's layout, its projects and the caller's directory.
import type { GitRunner } from "../core/git.ts";
import type { StoreServiceContext } from "../store/context.ts";
import type { CiClock } from "./ci.ts";
import type { Project } from "./projects.ts";

export interface WorkContext extends StoreServiceContext {
  /** Local Git reads; fetches and pushes use a network-capable runner. */
  readonly git: GitRunner;
  readonly projects: readonly Project[];
  /**
   * The caller's working directory: it selects a bare work ID's project and the checkout to review.
   */
  readonly cwd: string;
  /** The clock of the CI wait of `work close`; the system clock by default. */
  readonly ciClock?: CiClock;
}
