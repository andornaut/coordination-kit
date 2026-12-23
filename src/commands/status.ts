// `coordination-kit status [ADDRESS...]`: what needs attention, read from the store and the
// configuration alone with no Git: pending questions, unread messages, stale wake
// servers and whether wakes are paused. Work items are `work list`. The report always prints; a
// store that could not be read then fails the command with its cause. A root without a store yet is
// complete.
import type { Handler, Io } from "../core/cli/io.ts";
import { collectStatus, statusStoreFailure } from "../status/collect.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { incompleteFailure, verbFamily } from "./args.ts";
import { statusText } from "./statusText.ts";

export const status: Handler = verbFamily((io: Io, root: string) => ({ io, root }))(
  "status",
  {},
  ({ root }, _values, addresses) => collectStatus(root, addresses),
  statusText,
  ["[ADDRESS...]"],
  (report) => {
    if (report.store.status !== "unavailable") {
      return undefined;
    }
    const failure = incompleteFailure(report[statusStoreFailure]);
    // A failure a retry may clear keeps the transient code and names the store's own.
    return failure === report[statusStoreFailure]
      ? failure
      : new ReasonedStoreError("status-incomplete", `the store is ${report.store.reason}`);
  },
);
