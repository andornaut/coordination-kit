import type { Io } from "../../core/cli/io.ts";
import { loadExternalLayout } from "../../core/configuration/external.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { systemClock, verbFamily } from "../args.ts";
import { selectedGeneration } from "./selected.ts";

/** Service context with the coordinator layout and the caller's working directory. */
export function storeContext(
  io: Io,
  root: string,
): StoreServiceContext & {
  readonly cwd: string;
} {
  const generation = selectedGeneration(io);
  return {
    ...(generation ? { generation } : {}),
    clock: systemClock,
    cwd: io.cwd,
    env: io.env,
    layout:
      generation?.layout ??
      (io.externalRoot === undefined
        ? loadLayout(root)
        : loadExternalLayout(root, io.externalRoot)),
  };
}

/** The store verbs' wrapper over `storeContext`. */
export const storeVerb = verbFamily("store", storeContext);
