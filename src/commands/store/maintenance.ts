// `store verify` and `store prune`.
import type { Handler } from "../../core/cli/io.ts";
import { storePrune } from "../../store/maintenance/prune.ts";
import { storeVerify } from "../../store/maintenance/verify.ts";
import { storeVerb } from "./context.ts";

export const storeVerifyCommand: Handler = storeVerb(
  "store verify",
  {},
  (context) => storeVerify(context),
  ({ events, head }) =>
    `Verified ${events} event${events === 1 ? "" : "s"}; the head is sequence ${head.seq}\n`,
);

export const storePruneCommand: Handler = storeVerb(
  "store prune",
  {},
  (context) => storePrune(context),
  ({ events }) => `Pruned the journal from ${events.before} to ${events.after} events\n`,
);
