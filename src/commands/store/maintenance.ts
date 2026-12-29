// `store verify` and `store prune`.
import type { Handler } from "../../core/cli/io.ts";
import { counted, titled } from "../../core/cli/text.ts";
import { storePrune } from "../../store/maintenance/prune.ts";
import { storeVerify } from "../../store/maintenance/verify.ts";
import { isoInstant, text } from "../args.ts";
import { refuseArriving } from "../workspaceMove.ts";
import { storeVerb } from "./context.ts";

export const STORE_PRUNE_OPTIONS = { before: { type: "string" } } as const;

export const storeVerifyCommand: Handler = storeVerb(
  "store verify",
  {},
  (context) => storeVerify(context),
  ({ events, head }, _find, { about }) =>
    `${titled(`Verified ${counted(events, "event").toLowerCase()}`, about, "of")}; the head is sequence ${head.seq}\n`,
);

export const storePruneCommand: Handler = storeVerb(
  "store prune",
  STORE_PRUNE_OPTIONS,
  (context, values) => {
    refuseArriving(context.layout.root);
    const before = text(values, "before");
    return storePrune(context, before === undefined ? null : isoInstant(before, "--before"));
  },
  ({ events }, _find, { about }) =>
    `${titled("Pruned the journal", about, "of")} from ${events.before} to ${events.after} events\n`,
);
