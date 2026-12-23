// What every work verb runs against: the root's layout, its apps and the caller's directory.
import type { Layout } from "../core/configuration/layout.ts";
import type { GitRunner } from "../core/git.ts";
import type { StoreContext } from "../store/db.ts";
import type { WakePorts } from "../store/messages/wake.ts";
import type { App } from "./apps.ts";
import type { CiClock } from "./ci.ts";

export interface WorkContext extends StoreContext {
  /** The running CLI entry a Codex wake notice names; absent for in-process callers. */
  readonly entry?: string;
  /** Local Git reads; fetches and pushes use a network-capable runner. */
  readonly git: GitRunner;
  readonly layout: Layout;
  readonly apps: readonly App[];
  /** The caller's working directory: it selects a bare work ID's app and the checkout to review. */
  readonly cwd: string;
  readonly ports?: WakePorts;
  /** The clock of the CI wait of `work close`; the system clock by default. */
  readonly ciClock?: CiClock;
}
