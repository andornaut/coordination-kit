import type { Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { systemClock, verbFamily } from "../args.ts";

/** What a store verb runs against: the service context and the caller's working directory. */
interface StoreCommandContext extends StoreServiceContext {
  readonly cwd: string;
}

/** A store verb's context: the coordinator layout from `root`, the real clock and environment. */
export function storeContext(io: Io, root: string): StoreCommandContext {
  return { clock: systemClock, cwd: io.cwd, env: io.env, layout: loadLayout(root) };
}

/** The store verbs' wrapper over `storeContext`. */
export const storeVerb = verbFamily("store", storeContext);
