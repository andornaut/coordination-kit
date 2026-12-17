// `coordination-kit status [ADDRESS]`: the read-only status of every configured app's work items,
// as JSON or, for people, a Markdown digest.
import { EXIT_OK, type Handler, type Io } from "../core/cli/io.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { localGit } from "../core/git.ts";
import { collectStatus, incomplete } from "../status/collect.ts";
import { STATE_FILTERS, type StateFilter } from "../status/derive.ts";
import { renderMarkdown } from "../status/markdown.ts";
import { StoreError } from "../store/types.ts";
import { fail, optionalPositional, Usage, usage } from "./args.ts";

const STATUS_OPTIONS = {
  audit: { type: "boolean" },
  format: { type: "string" },
  since: { type: "string" },
  state: { multiple: true, type: "string" },
} as const;

export const STATUS_SPEC = {
  forms: [["[ADDRESS]", "since?", "state?", "audit?", "format?"]],
  group: "status",
  options: STATUS_OPTIONS,
  summary:
    "read-only status of every app's work items, or of one app (APP) or role (APP/ROLE), as JSON by default",
  values: {
    format: "json|markdown",
    since: "ISO_TIMESTAMP",
    state: "STATE",
  },
} as const satisfies CommandSpec & { group: "status" };

const ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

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
  if (since !== null && (!ISO.test(since) || Number.isNaN(Date.parse(since)))) {
    return statusUsage(io, new Usage("--since needs an ISO date or timestamp with a timezone"));
  }
  let report;
  try {
    report = collectStatus({ git: localGit(io.env), io }, root, {
      address,
      audit: values.audit === true,
      since,
      states: states as StateFilter[],
    });
  } catch (error) {
    return fail(io, error, (error) => statusUsage(io, error));
  }
  io.out(format === "markdown" ? renderMarkdown(report) : `${JSON.stringify(report)}\n`);
  return incomplete(report) ? fail(io, new StoreError("status-incomplete")) : EXIT_OK;
};
