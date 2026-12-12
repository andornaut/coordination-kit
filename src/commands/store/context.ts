import type { Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { systemClock, verbFamily } from "../args.ts";
import { selectedReader } from "./selected.ts";

/** Service context with the coordinator layout and the caller's working directory. */
export function storeContext(
  io: Io,
  root: string,
): StoreServiceContext & {
  readonly cwd: string;
  readonly selected: ReturnType<typeof selectedReader>;
} {
  return {
    clock: systemClock,
    cwd: io.cwd,
    env: io.env,
    layout: loadLayout(root),
    selected: selectedReader(io),
  };
}

/** The store verbs' wrapper over `storeContext`. */
export const storeVerb = verbFamily("store", storeContext);
