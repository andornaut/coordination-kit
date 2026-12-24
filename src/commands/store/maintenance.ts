// `store verify` and `store prune`.
import type { Handler } from "../../core/cli/io.ts";
import { storePrune } from "../../store/maintenance/prune.ts";
import { storeVerify } from "../../store/maintenance/verify.ts";
import { isoInstant, text } from "../args.ts";
import { storeVerb } from "./context.ts";

export const STORE_PRUNE_OPTIONS = { before: { type: "string" } } as const;

export const storeVerifyCommand: Handler = storeVerb(
  "store verify",
  {},
  (context) => storeVerify(context),
  ({ events, head }) =>
    `Verified ${events} event${events === 1 ? "" : "s"}; the head is sequence ${head.seq}\n`,
);

export const storePruneCommand: Handler = storeVerb(
  "store prune",
  STORE_PRUNE_OPTIONS,
  (context, values) => {
    const before = text(values, "before");
    return storePrune(context, before === undefined ? null : isoInstant(before, "--before"));
  },
  ({ events }) => `Pruned the journal from ${events.before} to ${events.after} events\n`,
);
