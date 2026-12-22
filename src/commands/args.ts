// What the command handlers share: the one option parser, the one verb wrapper
// for the store, `work` and `graph` verbs, reading parsed values, and the one exit-code rule that
// turns an error into its exit code and stderr. The real clock is read here and in the entry
// points only.
import { parseArgs } from "node:util";

import { ForgeError } from "../adapters/forge/types.ts";
import { AddressError, isMalformedAddress } from "../core/address.ts";
import { parseDuration } from "../core/cli/duration.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
  type Io,
  jsonLine,
} from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import type { Clock } from "../core/clock.ts";
import { ConfigInvalid, ConfigMissing } from "../core/configuration/layout.ts";
import { RegistryCrewUnconfigured, RegistryInvalid, RevisionConflict } from "../registry/store.ts";
import { StatusUsageError } from "../status/collect.ts";
import { DetailedStoreError, type JsonObject, reasonLine, StoreError } from "../store/types.ts";

export type Values = Record<string, string | boolean | string[] | undefined>;

/** The values `parseArgs` types for `options`. */
type Parsed<O extends Options> = ReturnType<
  typeof parseArgs<{ options: O; strict: true }>
>["values"];

type UsageProblem =
  | "unknown-option"
  | "option-value"
  | "unexpected-positional"
  | "positional-count"
  | "blank-positional"
  | { readonly kind: "repeated" | "missing" | "blank"; readonly name: string };

/** A usage error with an optional cause suitable for public guidance. */
export class Usage extends Error {
  readonly problem: UsageProblem | undefined;

  constructor(message?: string, problem?: UsageProblem) {
    super(message);
    this.problem = problem;
  }
}

/**
 * The parser's problem as a usage error. Its message is curated: the parser's own message can
 * repeat a supplied value.
 */
function parserUsage(error: unknown): Usage {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  switch (code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
      return new Usage("unknown option", "unknown-option");
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE": {
      // The parser's message names the option before any value: `Option '[-x, ]--NAME...`.
      const name = /^Option '(?:-[A-Za-z], )?--([a-z][a-z0-9-]*)/.exec(
        (error as Error).message,
      )?.[1];
      if (name === undefined) {
        return new Usage("an option is missing its value or takes none", "option-value");
      }
      return /does not take an argument/.test((error as Error).message)
        ? new Usage(`--${name} takes no value`, "option-value")
        : new Usage(`--${name} needs a value`, "option-value");
    }
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
      return new Usage("unexpected positional argument", "unexpected-positional");
    default:
      return new Usage();
  }
}

/** The one hint line: the help of the command, or the top-level help without one. */
export function helpHint(command: string | null): string {
  return `Hint: run coordination-kit ${command === null ? "" : `${command} `}--help\n`;
}

/**
 * The one usage-error printer. It prints `coordination-kit: MESSAGE`, where MESSAGE is the error's
 * own message as one printable line, such as `--state must be open or closed`, or `invalid arguments`
 * without one, then one hint line naming the command's help, and returns 2. `options` is the
 * command's option table; the hint names only its help.
 */
export function usage(
  io: Io,
  command: string | null,
  options: Options,
  error: unknown,
  help = helpHint(command),
): number {
  const message = reasonLine(errorMessage(error)) || "invalid arguments";
  io.err(`coordination-kit: ${message}\n${help}`);
  return EXIT_USAGE;
}

/** A blank option value; `id` names the positional ID. */
function blankOption(name: string): Usage {
  return new Usage(name === "id" ? "the ID is blank" : `--${name} is blank`, {
    kind: "blank",
    name,
  });
}

/** Refuse a blank string option value, including any entry of a repeated option. */
export function refuseBlankValues(values: Values): void {
  for (const [name, value] of Object.entries(values)) {
    const entries = Array.isArray(value) ? value : [value];
    if (entries.some((entry) => typeof entry === "string" && entry.trim() === "")) {
      throw blankOption(name);
    }
  }
}

/** The wall clock the command layer passes down to library code. */
export const systemClock: Clock = () => new Date();

/**
 * Parse `args` strictly against `options`: an unknown option, a missing option value, a
 * single-value option given more than once, or a positional count other than `positionals` (none
 * for `"several"`) throws `Usage`. Options declared `multiple` repeat.
 */
export function parseOptions<const O extends Options>(
  options: O,
  args: readonly string[],
  positionals: number | "several" = 0,
): { readonly values: Parsed<O>; readonly positionals: string[] } {
  // An ID descriptor names the first positional argument, never a flag.
  const { id, ...flags } = options;
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: positionals !== 0 || id !== undefined,
      args: [...args],
      options: flags,
      strict: true,
      tokens: true,
    });
  } catch (error) {
    throw parserUsage(error);
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind === "option" && options[token.name]?.multiple !== true) {
      if (seen.has(token.name)) {
        throw new Usage(`--${token.name} must be given once`, {
          kind: "repeated",
          name: token.name,
        });
      }
      seen.add(token.name);
    }
  }
  if (positionals === "several") {
    if (parsed.positionals.length === 0) {
      throw new Usage("expected at least 1 positional argument", "positional-count");
    }
    return { positionals: parsed.positionals, values: parsed.values as Parsed<O> };
  }
  if (id !== undefined && parsed.positionals.length === positionals + 1) {
    (parsed.values as Values).id = parsed.positionals.shift()!;
  }
  if (parsed.positionals.length !== positionals) {
    // An ID descriptor's positional is optional.
    const count = id === undefined ? `${positionals}` : `at most ${positionals + 1}`;
    throw new Usage(`expected ${count} positional argument(s)`, "positional-count");
  }
  return { positionals: parsed.positionals, values: parsed.values as Parsed<O> };
}

/** Parse `args` with at most one positional argument, such as an optional address. */
export function optionalPositional<const O extends Options>(
  options: O,
  args: readonly string[],
): { readonly values: Parsed<O>; readonly positional: string | null } {
  let parsed;
  try {
    parsed = parseOptions(options, args, 1);
  } catch (error) {
    if (!(error instanceof Usage) || error.problem !== "positional-count") {
      throw error;
    }
    try {
      parsed = parseOptions(options, args, 0);
    } catch (error) {
      if (error instanceof Usage && error.problem === "positional-count") {
        throw new Usage("expected at most 1 positional argument(s)", "positional-count");
      }
      throw error;
    }
  }
  const positional = parsed.positionals[0] ?? null;
  if (positional !== null && positional.trim() === "") {
    throw new Usage("a positional argument is blank", "blank-positional");
  }
  return { positional, values: parsed.values };
}

/**
 * What a printed result means for the exit code: nothing (0), problems the result reports (1,
 * nothing on stderr), or an error `fail` reports after it.
 */
export type Outcome = "problems" | Error | undefined;

/**
 * The one wrapper for the store, `work` and `graph` verbs. It parses with `parseOptions`, also
 * refusing a blank option value or positional, builds the context and runs `action`. A string
 * result prints as is; any other result prints as one JSON line. The result exits 0, or by its
 * `outcome`: 1 with nothing on stderr for `"problems"`, or an error reported by `fail`. A `Usage`
 * error prints through `usage` and exits 2; any other error goes to `fail`.
 */
export function verbFamily<C>(contextOf: (io: Io, root: string) => C): <Result>(
  command: string,
  options: Options,
  action: (context: C, values: Values, positionals: readonly string[]) => Result,
  positionals?: number | "optional" | "several",
  outcome?: (result: Awaited<Result>) => Outcome,
  /** The text form the format `text` prints in place of the JSON line. */
  render?: (result: Awaited<Result>) => string,
) => Handler {
  return (command, options, action, positionals = 0, outcome, render) =>
    async (io, root, args) => {
      let parsed;
      try {
        if (positionals === "optional") {
          const { positional, values } = optionalPositional(options, args);
          parsed = { positionals: positional === null ? [] : [positional], values };
        } else {
          parsed = parseOptions(options, args, positionals);
        }
        refuseBlankValues(parsed.values as Values);
        if (parsed.positionals.some((value) => value.trim() === "")) {
          throw new Usage("a positional argument is blank", "blank-positional");
        }
      } catch (error) {
        return usage(io, command, options, error);
      }
      try {
        const result = await action(
          contextOf(io, root),
          parsed.values as Values,
          parsed.positionals,
        );
        io.out(
          typeof result === "string"
            ? result
            : io.format === "text" && render !== undefined
              ? render(result)
              : jsonLine(result),
        );
        const after = outcome?.(result);
        if (after === undefined) {
          return EXIT_OK;
        }
        return after === "problems"
          ? EXIT_INVALID
          : fail(io, after, (error) => usage(io, command, options, error));
      } catch (error) {
        return fail(io, error, (error) => usage(io, command, options, error));
      }
    };
}

export function text(values: Values, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

export function required(values: Values, key: string): string {
  const value = text(values, key);
  if (value === undefined) {
    throw new Usage(`--${key} is required`, { kind: "missing", name: key });
  }
  return value;
}

/**
 * The milliseconds of the duration option `key` (`30s`, `15m`, `2h` or `0`), `fallback` when it
 * is absent. A value that is not a duration, or above `max`, is a usage error.
 */
export function duration(
  values: Values,
  key: string,
  fallback: number,
  max = Number.POSITIVE_INFINITY,
): number {
  const value = text(values, key);
  if (value === undefined) {
    return fallback;
  }
  const milliseconds = parseDuration(value);
  if (milliseconds === null || milliseconds > max) {
    throw new Usage(
      `--${key} must be a duration such as 30s, 15m or 2h, or 0${
        Number.isFinite(max) ? `, at most ${max / 3_600_000}h` : ""
      }`,
    );
  }
  return milliseconds;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Refusal codes a retry may clear: a busy, unavailable or concurrently changed store, registry or
 * forge, a failed Git read of an app's checkout, CI still running on a candidate, or a report that
 * could not read every source.
 * They exit 1, not 3.
 */
export const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "ai-review-provider-failure",
  "app-git-failed",
  "config-conflict",
  "forge-cli-unavailable",
  "forge-request-failed",
  "journal-busy",
  "registry-conflict",
  "registry-unavailable",
  "status-incomplete",
  "work-push-unconfirmed",
  "work-remote-unreachable",
]);

/** How the one exit-code rule reports an error. */
export type Failure =
  | { readonly exit: typeof EXIT_USAGE }
  | {
      readonly exit: typeof EXIT_REFUSED;
      readonly code: string;
      readonly reason?: string;
      readonly details?: JsonObject;
    }
  | { readonly exit: typeof EXIT_INVALID; readonly message: string };

/** A refusal's short reason: one line of printable ASCII. */
const REASON = /^[\x20-\x7e]{1,260}$/u;

/** The refusal code and short reason of a domain error, or undefined for anything else. */
function refusalOf(
  error: unknown,
): { readonly code: string; readonly reason?: string; readonly details?: JsonObject } | undefined {
  if (error instanceof StoreError) {
    const reason = "reason" in error && typeof error.reason === "string" ? error.reason : "";
    const details = error instanceof DetailedStoreError ? { details: error.details } : {};
    return REASON.test(reason)
      ? { code: error.code, reason, ...details }
      : { code: error.code, ...details };
  }
  if (error instanceof AddressError) {
    return { code: "address-unknown" };
  }
  if (error instanceof ConfigMissing) {
    return { code: "config-missing", reason: reasonLine(error.path) };
  }
  if (error instanceof ConfigInvalid) {
    return { code: "config-invalid", reason: reasonLine(error.issues.join("; ")) };
  }
  if (error instanceof RegistryInvalid) {
    return { code: "registry-invalid", reason: reasonLine(error.issues.join("; ")) };
  }
  if (error instanceof RegistryCrewUnconfigured) {
    return REASON.test(error.key)
      ? { code: "registry-crew-unconfigured", reason: error.key }
      : { code: "registry-crew-unconfigured" };
  }
  if (error instanceof RevisionConflict) {
    return { code: "registry-conflict" };
  }
  if (error instanceof ForgeError) {
    return { code: error.code };
  }
  return undefined;
}

/**
 * The one exit-code rule for errors. A usage error (bad arguments, a malformed address) is 2. A
 * refusal (a `StoreError`, including `ReasonedStoreError`, or another domain refusal such as an
 * unknown address, app or crew) is 3, unless its code is in `TRANSIENT_CODES`. Anything else, such
 * as an I/O, lock, Git or validation failure, is 1. A command whose report finds problems exits 1
 * after it without an error.
 */
export function classify(error: unknown): Failure {
  if (error instanceof Usage || error instanceof StatusUsageError || isMalformedAddress(error)) {
    return { exit: EXIT_USAGE };
  }
  const refusal = refusalOf(error);
  if (refusal === undefined) {
    return { exit: EXIT_INVALID, message: errorMessage(error) };
  }
  if (TRANSIENT_CODES.has(refusal.code)) {
    const reason = refusal.reason === undefined ? "" : `: ${refusal.reason}`;
    return { exit: EXIT_INVALID, message: `${refusal.code}${reason}` };
  }
  return { exit: EXIT_REFUSED, ...refusal };
}

/** Print a refusal as the one stderr line `{"error":CODE,...}` and return 3. */
export function refuse(io: Io, code: string, details: JsonObject = {}): number {
  io.err(`${JSON.stringify({ error: code, ...details })}\n`);
  return EXIT_REFUSED;
}

/**
 * Report `error` by the one exit-code rule and return its exit code: `printUsage` prints a usage
 * error (by default `usage` without a command) and returns 2; a refusal is its one JSON stderr
 * line; anything else prints `coordination-kit: MESSAGE`, or `coordination-kit: CODE[: REASON]`
 * for a transient refusal.
 */
export function fail(io: Io, error: unknown, printUsage?: (error: unknown) => number): number {
  const failure = classify(error);
  switch (failure.exit) {
    case EXIT_USAGE:
      return printUsage === undefined ? usage(io, null, {}, error) : printUsage(error);
    case EXIT_REFUSED:
      return refuse(io, failure.code, {
        ...(failure.reason === undefined ? {} : { reason: failure.reason }),
        ...failure.details,
      });
    default:
      io.err(`coordination-kit: ${failure.message}\n`);
      return EXIT_INVALID;
  }
}

const SINCE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;

/**
 * The one `--since` rule: an ISO 8601 date, read as midnight UTC, or a timestamp with a timezone,
 * normalized to the store's `toISOString` form for ordered comparison. A time without a timezone
 * is a usage error rather than local time.
 */
export function isoInstant(value: string): string {
  if (!SINCE.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Usage("--since needs an ISO date or timestamp with a timezone");
  }
  return new Date(value).toISOString();
}

/**
 * The error a partial report ends with: the unavailable source's own refusal when a retry cannot
 * clear it, else the transient `status-incomplete`.
 */
export function incompleteFailure(cause: unknown): Error {
  return cause instanceof Error && classify(cause).exit === EXIT_REFUSED
    ? cause
    : new StoreError("status-incomplete");
}
