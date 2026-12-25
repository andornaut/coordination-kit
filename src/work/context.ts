// What every work verb runs against: the root's layout, its apps and the caller's directory.
import type { GitRunner } from "../core/git.ts";
import type { StoreServiceContext } from "../store/context.ts";
import type { App } from "./apps.ts";
import type { CiClock } from "./ci.ts";

export interface WorkContext extends StoreServiceContext {
  /** Local Git reads; fetches and pushes use a network-capable runner. */
  readonly git: GitRunner;
  readonly apps: readonly App[];
  /** The caller's working directory: it selects a bare work ID's app and the checkout to review. */
  readonly cwd: string;
  /** The clock of the CI wait of `work close`; the system clock by default. */
  readonly ciClock?: CiClock;
}
