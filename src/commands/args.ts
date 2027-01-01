// What the command handlers share: the one option parser, the one verb wrapper, reading parsed
// values, and the one exit-code rule that turns an error into its exit code and stderr. The real
// clock is read here and in the entry points only.
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  print,
  type Rendered,
} from "../core/cli/io.ts";
import { WorkspaceForeign } from "../core/cli/root.ts";
import { workspaceTitle } from "../core/cli/text.ts";
import type { Options } from "../core/cli/usage.ts";
import type { Clock } from "../core/clock.ts";
import { CheckoutAmbiguous } from "../core/configuration/findWorkspace.ts";
import { CONFIG_FILE_NAME, ConfigInvalid, ConfigMissing } from "../core/configuration/layout.ts";
import { UserConfigInvalid } from "../core/configuration/userConfig.ts";
import { errorMessage } from "../core/errors.ts";
import { MAX_REASON } from "../core/limits.ts";
import { CONVERSATION_ID_PATTERN, isRecord, type ValidationError } from "../core/validate.ts";
import { LaunchRefusal } from "../launch/index.ts";
import { type Harness, HARNESSES } from "../registry/schema.ts";
import { RegistryInvalid, RegistryRoleUnconfigured, RevisionConflict } from "../registry/store.ts";
import { DetailedStoreError, type JsonObject, reasonLine, StoreError } from "../store/types.ts";
import { SYNC_TRANSIENT_CODES } from "../work/journalSync.ts";
import { REASONS } from "./refusals.ts";
import { type SessionLookup, sessionLookup } from "./sessionLookup.ts";

export type Values = Record<string, string | boolean | string[] | undefined>;

/** The values `parseArgs` types for `options`. */
type Parsed<O extends Options> = ReturnType<
  typeof parseArgs<{ options: O; strict: true }>
>["values"];

/** A usage error: bad arguments, reported with exit 2. Its message never repeats a value. */
export class Usage extends Error {}

/** The name of the option token `token`: the text before `=`, never a value. */
export function optionName(token: string): string {
  return token.startsWith("--") ? token.split("=")[0]! : token.slice(0, 2);
}

/** The first option of `args` that `options` does not declare, by name; "" when none is found. */
function unknownOption(options: Options, args: readonly string[]): string {
  for (const [index, token] of args.entries()) {
    if (token === "--") {
      break;
    }
    // A token after a string option is its value, whatever it looks like.
    const value = options[args[index - 1]?.slice(2) ?? ""]?.type === "string";
    if (token.startsWith("-") && token !== "-" && !value) {
      const name = optionName(token);
      if (!name.startsWith("--") || options[name.slice(2)] === undefined) {
        return ` ${name}`;
      }
    }
  }
  return "";
}

/**
 * The parser's problem as a usage error. Its message is curated: the parser's own message can
 * repeat a supplied value.
 */
function parserUsage(error: unknown, options: Options, args: readonly string[]): Usage {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  switch (code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
      return new Usage(`unknown option${unknownOption(options, args)}`);
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE": {
      // The parser's message names the option before any value: `Option '[-x, ]--NAME...`.
      const name = /^Option '(?:-[A-Za-z], )?--([a-z][a-z0-9-]*)/.exec(
        (error as Error).message,
      )?.[1];
      if (name === undefined) {
        return new Usage("an option is missing its value or takes none");
      }
      return /does not take an argument/.test((error as Error).message)
        ? new Usage(`--${name} takes no value`)
        : new Usage(`--${name} needs a value`);
    }
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
      return new Usage("unexpected argument");
    default:
      return new Usage();
  }
}

/** The one hint line: the help of the command, or the top-level help without one. */
function helpHint(command: string | null): string {
  return `Hint: run coordination-kit ${command === null ? "" : `${command} `}--help\n`;
}

/**
 * The one usage-error printer. It prints `coordination-kit: MESSAGE`, where MESSAGE is the error's
 * own message as one printable line, such as `--state must be open or closed`, or `invalid
 * arguments` without one, then one hint line naming the help of the command, or the top-level help
 * for null, and returns 2.
 */
export function usage(io: Io, command: string | null, error: unknown): number {
  const message = reasonLine(errorMessage(error)) || "invalid arguments";
  io.err(`coordination-kit: ${message}\n${helpHint(command)}`);
  return EXIT_USAGE;
}

/**
 * The one check of an argument's form: `value` when `valid` accepts it, else the usage error
 * `WHAT must be FORM`, which never repeats the value. WHAT names the option (`--harness`) or the
 * positional argument (`WORK`); FORM is the accepted form, such as `claude or codex`. Exit 3 is for
 * a well-formed value that is refused.
 */
export function wellFormed(
  what: string,
  value: string,
  valid: RegExp | ((value: string) => boolean),
  form: string,
): string {
  if (!(typeof valid === "function" ? valid(value) : valid.test(value))) {
    throw new Usage(`${what} must be ${form}`);
  }
  return value;
}

/** The option of commands that show only the sessions of one harness. */
export const HARNESS_OPTIONS = { harness: { type: "string" } } as const;

/** The harness that `--harness` names. */
export function harnessName(value: string): Harness {
  return wellFormed(
    "--harness",
    value,
    (name) => (HARNESSES as readonly string[]).includes(name),
    HARNESSES.join(", "),
  ) as Harness;
}

/** A conversation ID given as `what`: a lowercase UUID. */
export function conversationId(what: string, value: string): string {
  return wellFormed(what, value, CONVERSATION_ID_PATTERN, "a conversation ID, a lowercase UUID");
}

/** Refuse a blank string option value, including any entry of a repeated option. */
export function refuseBlankValues(values: Values): void {
  for (const [name, value] of Object.entries(values)) {
    const entries = Array.isArray(value) ? value : [value];
    if (entries.some((entry) => typeof entry === "string" && entry.trim() === "")) {
      throw new Usage(name === "id" ? "the ID is blank" : `--${name} is blank`);
    }
  }
}

/** The wall clock the command layer passes down to library code. */
export const systemClock: Clock = () => new Date();

/**
 * The positional arguments of `args`, read leniently against `options` so even a malformed command
 * can name one. A parser failure gives no positionals.
 */
export function lenientPositionals(options: Options, args: readonly string[]): string[] {
  try {
    return parseArgs({
      allowPositionals: true,
      args: [...args],
      options,
      strict: false,
    }).positionals;
  } catch {
    return [];
  }
}

/**
 * Parse `args` strictly against `options`: an unknown option, a missing option value, a
 * single-value option given more than once, a missing positional argument or one too many throws
 * `Usage`. Options declared `multiple` repeat. `positionals` names the positional arguments as the
 * help forms do: `NAME` is required, `[NAME]` optional, `NAME...` one or more and `[NAME...]` any
 * number. An ID descriptor in `options` takes one more leading argument, as `values.id`.
 */
export function parseOptions<const O extends Options>(
  options: O,
  args: readonly string[],
  positionals: readonly string[] = [],
): { readonly values: Parsed<O>; readonly positionals: string[] } {
  // An ID descriptor names the first positional argument, never a flag.
  const { id, ...flags } = options;
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: positionals.length > 0 || id !== undefined,
      args: [...args],
      options: flags,
      strict: true,
      tokens: true,
    });
  } catch (error) {
    throw parserUsage(error, flags, args);
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind === "option" && options[token.name]?.multiple !== true) {
      if (seen.has(token.name)) {
        throw new Usage(`--${token.name} is given more than once`);
      }
      seen.add(token.name);
    }
  }
  const required = positionals.filter((name) => !name.startsWith("["));
  const most = positionals.some((name) => name.includes("...")) ? Infinity : positionals.length;
  if (id !== undefined && parsed.positionals.length === most + 1) {
    (parsed.values as Values).id = parsed.positionals.shift()!;
  }
  if (parsed.positionals.length < required.length) {
    const missing = required[parsed.positionals.length]!.replace("...", "");
    throw new Usage(`${missing} is required`);
  }
  if (parsed.positionals.length > most) {
    throw new Usage("unexpected argument");
  }
  if (parsed.positionals.some((value) => value.trim() === "")) {
    throw new Usage("a positional argument is blank");
  }
  return { positionals: parsed.positionals, values: parsed.values as Parsed<O> };
}

/** What a text is about, as the command line says it. */
export interface Asked {
  /** The projects or addresses given, else the name of the workspace; "" when a line above names it. */
  readonly about: string;
  readonly values: Values;
}

/** Positional arguments that select parts of a workspace. */
const PARTS = /^\[(?:ADDRESS|PROJECT)\b/u;

/**
 * What a printed result means for the exit code: nothing (0), problems the result reports (1,
 * nothing on stderr), or an error `fail` reports after it.
 */
export type Outcome = "problems" | Error | undefined;

/**
 * The one wrapper of the verbs. It parses with `parseOptions`, also refusing a blank option value
 * or positional, builds the context and runs `action`. The result prints as `render` gives it,
 * which can look up the sessions that the result names by key and what the command is about, or
 * as one JSON line for `--format json`. It exits 0, or by its `outcome`: 1 with nothing on stderr
 * for `"problems"`, or an error reported by `fail`. A `Usage` error prints through `usage` and
 * exits 2; any other error goes to `fail`.
 */
export function verbFamily<C>(
  contextOf: (io: Io, root: string) => C,
): <Result>(
  command: string,
  options: Options,
  action: (context: C, values: Values, positionals: readonly string[]) => Result,
  render: (result: Awaited<Result>, find: SessionLookup, asked: Asked) => string | Rendered,
  positionals?: readonly string[],
  outcome?: (result: Awaited<Result>) => Outcome,
) => Handler {
  return (command, options, action, render, positionals = [], outcome) =>
    async (io, root, args) => {
      let parsed;
      try {
        parsed = parseOptions(options, args, positionals);
        refuseBlankValues(parsed.values as Values);
      } catch (error) {
        return usage(io, command, error);
      }
      try {
        const result = await action(
          contextOf(io, root),
          parsed.values as Values,
          parsed.positionals,
        );
        const parts = positionals.some((name) => PARTS.test(name)) ? parsed.positionals : [];
        const about = [...new Set(parts)].join(", ") || workspaceTitle(io);
        const values = parsed.values as Values;
        print(io, result, (value) => render(value, sessionLookup(root), { about, values }));
        const after = outcome?.(result);
        if (after === undefined) {
          return EXIT_OK;
        }
        return after === "problems" ? EXIT_INVALID : fail(io, after, command);
      } catch (error) {
        return fail(io, error, command);
      }
    };
}

export function text(values: Values, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

/** The descriptor that a file option reads for `-`. */
const STDIN = 0;

/**
 * The text of FILE, which the option `what` names from `cwd`, or of standard input for `-`. One that
 * cannot be read is a usage error, like any other bad argument.
 */
function fileText(cwd: string, what: string, file: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file === "-" ? STDIN : resolve(cwd, file));
  } catch (error) {
    // The system's message names the path, which a usage error never repeats.
    const code = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
    throw new Usage(`${what} cannot be read${code}`);
  }
  if (!isUtf8(bytes)) {
    throw new StoreError("text-encoding-invalid");
  }
  return bytes.toString("utf8");
}

/** The text that `--NAME` gives, or the file of `--NAME-file`: exactly one of the two. */
export function textOrFile(cwd: string, values: Values, name: string): string {
  const [given, file] = [text(values, name), text(values, `${name}-file`)];
  if ((given === undefined) === (file === undefined)) {
    throw new Usage(`give exactly one of --${name} or --${name}-file`);
  }
  return given ?? fileText(cwd, `--${name}-file`, file!);
}

/** As `textOrFile`, for a text that is not kept byte for byte: a file loses its last line feed. */
export function fieldText(cwd: string, values: Values, name: string): string {
  const value = textOrFile(cwd, values, name);
  return text(values, name) === undefined ? value.replace(/\n$/u, "") : value;
}

export function required(values: Values, key: string): string {
  const value = text(values, key);
  if (value === undefined) {
    throw new Usage(key === "id" ? "ID is required" : `--${key} is required`);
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

/**
 * Refusal codes a retry may clear: a busy, unavailable or concurrently changed store, registry or
 * forge, a failed Git read of a project's checkout, CI still running on a candidate, or a report
 * that could not read every source. They exit 1, not 3.
 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "project-git-failed",
  "config-conflict",
  "forge-cli-unavailable",
  "forge-request-failed",
  "registry-conflict",
  "registry-unavailable",
  "status-incomplete",
  ...SYNC_TRANSIENT_CODES,
]);

/** How the one exit-code rule reports an error. */
type Failure =
  | { readonly exit: typeof EXIT_USAGE }
  | ({ readonly exit: typeof EXIT_REFUSED } & Refusal)
  | { readonly exit: typeof EXIT_INVALID; readonly message: string };

/** A refusal's short reason: one line of printable ASCII. */
const REASON = new RegExp(`^[\\x20-\\x7e]{1,${MAX_REASON}}$`, "u");

interface Refusal {
  readonly code: string;
  readonly reason?: string;
  readonly details?: JsonObject;
}

/** The file that ERROR is about, and what is wrong in it. */
const fileIssues = ({ issues, subject }: ValidationError): string =>
  reasonLine(`${subject}: ${issues.join("; ")}`);

/** The refusal code and own short reason of a domain error, or undefined for anything else. */
function domainRefusal(error: unknown): Refusal | undefined {
  if (error instanceof StoreError) {
    const reason = "reason" in error && typeof error.reason === "string" ? error.reason : "";
    const details = error instanceof DetailedStoreError ? { details: error.details } : {};
    return REASON.test(reason)
      ? { code: error.code, reason, ...details }
      : { code: error.code, ...details };
  }
  if (error instanceof AddressError) {
    return { code: "address-unknown", reason: reasonLine(error.message) };
  }
  if (error instanceof ConfigMissing) {
    return {
      code: "config-missing",
      reason: reasonLine(
        `${CONFIG_FILE_NAME} does not exist; run init, or name the root with --workspace`,
      ),
    };
  }
  if (error instanceof WorkspaceForeign) {
    return { code: "workspace-foreign", reason: reasonLine(error.message) };
  }
  if (error instanceof CheckoutAmbiguous) {
    return {
      code: "workspace-ambiguous",
      details: { workspaces: [...error.roots] },
      reason: reasonLine(error.message),
    };
  }
  if (error instanceof ConfigInvalid) {
    return { code: "config-invalid", reason: fileIssues(error) };
  }
  if (error instanceof UserConfigInvalid) {
    return { code: "user-config-invalid", reason: reasonLine(error.message) };
  }
  if (error instanceof RegistryInvalid) {
    return { code: "registry-invalid", reason: fileIssues(error) };
  }
  if (error instanceof RegistryRoleUnconfigured) {
    return {
      code: "registry-role-unconfigured",
      reason: reasonLine(
        `a session has the address ${error.key}, which is not in coordination-kit.json; ` +
          "if another clone renamed it, run the same rename here: docs/guides/operations.md",
      ),
    };
  }
  if (error instanceof RevisionConflict) {
    return { code: "registry-conflict" };
  }
  if (error instanceof LaunchRefusal) {
    return { code: error.code, details: error.detail, reason: reasonLine(error.message) };
  }
  if (error instanceof ForgeError) {
    return { code: error.code };
  }
  return undefined;
}

/** A domain error's refusal, with the reason of its code when the error has none of its own. */
function refusalOf(error: unknown): Refusal | undefined {
  const refusal = domainRefusal(error);
  const reason = refusal?.reason ?? REASONS[refusal?.code ?? ""];
  return refusal === undefined || reason === undefined ? refusal : { ...refusal, reason };
}

/**
 * The one exit-code rule for errors. A usage error (bad arguments, a malformed address) is 2. A
 * refusal (a `StoreError`, including `ReasonedStoreError`, or another domain refusal such as an
 * unknown address, project or role) is 3, unless its code is in `TRANSIENT_CODES`. Anything else,
 * such as an I/O, lock, Git or validation failure, is 1. A command whose report finds problems
 * exits 1 after it without an error.
 */
export function classify(error: unknown): Failure {
  if (error instanceof Usage || isMalformedAddress(error)) {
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

/**
 * The text of a refusal or failure `message` with the workspace that the command searched, unless the
 * message has its path.
 */
export function located(io: Io, message: string, code = ""): string {
  const { nowhere, workspace } = io;
  const name = workspaceTitle(io);
  if (name === "") {
    return message;
  }
  if (nowhere === true && code.endsWith("-unknown")) {
    // The reason of a message or question is its ID alone.
    return /^(?:message|question)-/u.test(code)
      ? `no known workspace has it: ${message}`
      : `every known workspace: ${message}`;
  }
  // The path of a folder whose name only begins the same is another one.
  const [, ...after] = message.split(workspace!);
  return after.some((rest) => !/^[\w-]|^\.\w/u.test(rest)) ? message : `${name}: ${message}`;
}

/**
 * Print a refusal on stderr and return 3: `coordination-kit: WORKSPACE: REASON (CODE)`, or
 * `coordination-kit: WORKSPACE: CODE` without a reason, then a line for each of its `blockers` or `workspaces`. For
 * `--format json` it is the one line `{"error":CODE,...}`.
 */
function refuse(io: Io, code: string, details: JsonObject = {}): number {
  if (io.format === "json") {
    io.err(`${JSON.stringify({ error: code, ...details })}\n`);
  } else {
    const { blockers, reason, workspaces } = details;
    const message = typeof reason === "string" ? `${reason} (${code})` : code;
    io.err(`coordination-kit: ${located(io, message, code)}\n`);
    for (const { id, kind, settle } of Array.isArray(blockers) ? blockers.filter(isRecord) : []) {
      io.err(`  ${String(kind)} ${String(id)}: ${String(settle)}\n`);
    }
    for (const root of Array.isArray(workspaces) ? workspaces : []) {
      io.err(`  ${String(root)}\n`);
    }
  }
  return EXIT_REFUSED;
}

/**
 * Report `caught` by the one exit-code rule, a missing configuration outside a workspace as why the command
 * needs one, and return its exit code: a usage error prints through
 * `usage` for `command` and returns 2; a refusal is its one stderr line; anything else prints
 * `coordination-kit: MESSAGE`, or `coordination-kit: CODE[: REASON]` for a transient refusal.
 */
export function fail(io: Io, caught: unknown, command: string | null = null): number {
  const error = caught instanceof ConfigMissing && io.outside !== undefined ? io.outside() : caught;
  const failure = classify(error);
  if (io.failed !== undefined && failure.exit !== EXIT_USAGE) {
    const { code = "workspace-unreadable", reason } = refusalOf(error) ?? {};
    io.failed({ error: code, reason: reason ?? reasonLine(errorMessage(error)) });
    return failure.exit;
  }
  switch (failure.exit) {
    case EXIT_USAGE:
      return usage(io, command, error);
    case EXIT_REFUSED:
      return refuse(io, failure.code, {
        ...(failure.reason === undefined ? {} : { reason: failure.reason }),
        ...failure.details,
      });
    default:
      io.err(`coordination-kit: ${located(io, failure.message)}\n`);
      return EXIT_INVALID;
  }
}

const SINCE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;

/**
 * The one rule of `--since` and `--before`, which `option` names: an ISO 8601 date, read as
 * midnight UTC, or a timestamp with a timezone, normalized to the store's `toISOString` form for
 * ordered comparison. A time without a timezone is a usage error rather than local time.
 */
export function isoInstant(value: string, option = "--since"): string {
  const time = SINCE.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time) || !calendarDate(value)) {
    throw new Usage(`${option} needs an ISO date or timestamp with a timezone`);
  }
  return new Date(time).toISOString();
}

/** Whether the date portion is a real calendar date, rather than one Date.parse normalizes. */
function calendarDate(value: string): boolean {
  const date = value.slice(0, 10);
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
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
