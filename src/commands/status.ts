// `coordination-kit status [ADDRESS]`: the read-only status of every configured app's work items,
// as JSON or, for people, a Markdown digest.
import { AddressError } from "../core/address.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../core/cli/io.ts";
import { type CommandSpec, formSynopsis, usageText } from "../core/cli/usage.ts";
import { localGit } from "../core/git.ts";
import { collectStatus, incomplete, StatusUsageError } from "../status/collect.ts";
import { STATE_FILTERS, type StateFilter } from "../status/derive.ts";
import { renderMarkdown } from "../status/markdown.ts";
import { errorMessage, optionalPositional, usageHint } from "./args.ts";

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
const USAGE = usageText("coordination-kit", formSynopsis({}, "status", STATUS_SPEC));

function usage(io: Io, reason?: string): number {
  if (reason !== undefined) {
    io.err(`coordination-kit: ${reason}\n`);
  }
  io.err(`coordination-kit: ${USAGE} [--root DIR]\n`);
  return EXIT_USAGE;
}

export const status: Handler = (io, root, args) => {
  let parsed;
  try {
    parsed = optionalPositional(STATUS_OPTIONS, args);
  } catch (error) {
    const code = usage(io);
    io.err(usageHint("status", STATUS_OPTIONS, error));
    return code;
  }
  const { positional: address, values } = parsed;
  const format = values.format ?? "json";
  const states = values.state ?? [];
  const since = values.since ?? null;
  if (!["json", "markdown"].includes(format)) {
    return usage(io, "--format must be json or markdown");
  }
  if (states.some((state) => !(STATE_FILTERS as readonly string[]).includes(state))) {
    return usage(io, `--state must be one of ${STATE_FILTERS.join(", ")}`);
  }
  if (since !== null && (!ISO.test(since) || Number.isNaN(Date.parse(since)))) {
    return usage(io, "--since needs an ISO date or timestamp with a timezone");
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
    if (error instanceof StatusUsageError) {
      return usage(io, error.message);
    }
    if (error instanceof AddressError) {
      io.err(`coordination-kit: unknown-address: ${error.message}\n`);
      return EXIT_INVALID;
    }
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  io.out(format === "markdown" ? renderMarkdown(report) : `${JSON.stringify(report)}\n`);
  return incomplete(report) ? EXIT_INVALID : EXIT_OK;
};
