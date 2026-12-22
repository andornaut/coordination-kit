import type { Handler } from "../../core/cli/io.ts";
import { storePrune } from "../../store/maintenance/prune.ts";
import { storeVerb } from "./context.ts";

export const STORE_PRUNE_OPTIONS = {} as const;

export const storePruneCommand: Handler = storeVerb(
  "store prune",
  STORE_PRUNE_OPTIONS,
  (context) => storePrune(context),
  ({ events }) => `Pruned the journal from ${events.before} to ${events.after} events\n`,
);
