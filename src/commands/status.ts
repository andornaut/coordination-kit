// `coordination-kit status [ADDRESS]`: what needs attention, read from the store and the
// configuration alone with no Git: pending questions, unread originals, active holds and stale
// channel servers, as JSON or, for people, a Markdown digest. Work items are `work list`.
import { EXIT_OK, type Handler, type Io } from "../core/cli/io.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { collectStatus, incomplete, statusStoreFailure } from "../status/collect.ts";
import { renderMarkdown } from "../status/markdown.ts";
import { fail, incompleteFailure, optionalPositional, Usage, usage } from "./args.ts";

const STATUS_OPTIONS = {
  format: { type: "string" },
} as const;

export const STATUS_SPEC = {
  forms: [["[ADDRESS]", "format?"]],
  group: "status",
  options: STATUS_OPTIONS,
  summary:
    "pending questions, unread messages, active holds and stale channel servers of every app, or " +
    "of one app (APP) or role (APP/ROLE), as JSON by default",
  values: {
    format: "json|markdown",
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
  if (!["json", "markdown"].includes(format)) {
    return statusUsage(io, new Usage("--format must be json or markdown"));
  }
  let report;
  try {
    report = collectStatus({ io }, root, address);
  } catch (error) {
    return fail(io, error, (error) => statusUsage(io, error));
  }
  io.out(format === "markdown" ? renderMarkdown(report) : `${JSON.stringify(report)}\n`);
  return incomplete(report) ? fail(io, incompleteFailure(report[statusStoreFailure])) : EXIT_OK;
};
