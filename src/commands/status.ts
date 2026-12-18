// `coordination-kit status [ADDRESS]`: the read-only status of every configured app's open work
// items, as JSON or, for people, a Markdown digest. `--store-only` reads the store alone, with no
// Git. Closed history is `work list --closed --since T`.
import { EXIT_OK, type Handler, type Io } from "../core/cli/io.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { localGit } from "../core/git.ts";
import {
  collectStatus,
  collectStoreStatus,
  incomplete,
  statusStoreFailure,
} from "../status/collect.ts";
import { STATE_FILTERS, type StateFilter } from "../status/derive.ts";
import { renderMarkdown } from "../status/markdown.ts";
import { fail, incompleteFailure, isoInstant, optionalPositional, Usage, usage } from "./args.ts";

// CLEANUP (added 2026-12-17): `--since` and `--audit` are deprecated in favour of
// `work list --closed --since T [--audit]`; Coordination Kit 21 removes them from `status`.
const STATUS_OPTIONS = {
  audit: { type: "boolean" },
  format: { type: "string" },
  since: { type: "string" },
  state: { multiple: true, type: "string" },
  "store-only": { type: "boolean" },
} as const;

export const STATUS_SPEC = {
  forms: [
    ["[ADDRESS]", "since?", "state?", "audit?", "format?"],
    ["[ADDRESS]", "store-only", "format?"],
  ],
  group: "status",
  options: STATUS_OPTIONS,
  summary:
    "read-only status of every app's open work items, or of one app (APP) or role (APP/ROLE), as JSON by default",
  values: {
    format: "json|markdown",
    since: "ISO_TIMESTAMP",
    state: "STATE",
  },
} as const satisfies CommandSpec & { group: "status" };

function statusUsage(io: Io, error: unknown): number {
  return usage(io, "status", STATUS_OPTIONS, error);
}

export const status: Handler = (io, root, args) => {
  let parsed;
  try {
    parsed = optionalPositional(STATUS_OPTIONS, args);
  } catch (error) {
    return statusUsage(io, error);
  }
  const { positional: address, values } = parsed;
  const format = values.format ?? "json";
  const states = values.state ?? [];
  const since = values.since ?? null;
  if (!["json", "markdown"].includes(format)) {
    return statusUsage(io, new Usage("--format must be json or markdown"));
  }
  if (states.some((state) => !(STATE_FILTERS as readonly string[]).includes(state))) {
    return statusUsage(io, new Usage(`--state must be one of ${STATE_FILTERS.join(", ")}`));
  }
  const storeOnly = values["store-only"] === true;
  if (storeOnly && (since !== null || states.length > 0 || values.audit === true)) {
    return statusUsage(io, new Usage("--store-only takes no --since, --state or --audit"));
  }
  let report;
  try {
    if (since !== null) {
      isoInstant(since);
    }
    report = storeOnly
      ? collectStoreStatus({ io }, root, address)
      : collectStatus({ git: localGit(io.env), io }, root, {
          address,
          audit: values.audit === true,
          since,
          states: states as StateFilter[],
        });
  } catch (error) {
    return fail(io, error, (error) => statusUsage(io, error));
  }
  io.out(format === "markdown" ? renderMarkdown(report) : `${JSON.stringify(report)}\n`);
  return incomplete(report) ? fail(io, incompleteFailure(report[statusStoreFailure])) : EXIT_OK;
};
