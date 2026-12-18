// `coordination-kit status [ADDRESS]`: what needs attention, read from the store and the
// configuration alone with no Git: pending questions, unread originals, active holds, stale
// channel servers and whether wakes are paused, as JSON or, with `--format text`, a digest for
// people. Work items are `work list`. A printed report exits 0; `complete` is false when a source
// could not be read.
import { EXIT_OK, type Handler, type Io, jsonLine } from "../core/cli/io.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { collectStatus } from "../status/collect.ts";
import { renderText } from "../status/text.ts";
import { fail, optionalPositional, usage } from "./args.ts";

const STATUS_OPTIONS = {} as const;

export const STATUS_SPEC = {
  forms: [["[ADDRESS]"]],
  group: "status",
  options: STATUS_OPTIONS,
  summary:
    "pending questions, unread messages, active holds, stale channel servers and the wake pause " +
    "of every app, or of one app (APP) or role (APP/ROLE)",
  text: true,
} as const satisfies CommandSpec & { group: "status" };

function statusUsage(io: Io, error: unknown): number {
  return usage(io, "status", STATUS_OPTIONS, error);
}

export const status: Handler = (io, root, args) => {
  let address;
  try {
    address = optionalPositional(STATUS_OPTIONS, args).positional;
  } catch (error) {
    return statusUsage(io, error);
  }
  let report;
  try {
    report = collectStatus({ io }, root, address);
  } catch (error) {
    return fail(io, error, (error) => statusUsage(io, error));
  }
  io.out(io.format === "text" ? renderText(report) : jsonLine(report));
  return EXIT_OK;
};
