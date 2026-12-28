// Shared command contract: exit codes, process I/O and handler shape. `fail` in
// src/commands/args.ts applies the exit codes to errors.
export const EXIT_OK = 0;
/** Problems reported after the output, or an unexpected or transient failure a retry may clear. */
export const EXIT_INVALID = 1;
/** Bad arguments. */
export const EXIT_USAGE = 2;
/**
 * Refused: one stderr line, `coordination-kit: REASON (CODE)` or a JSON object `{"error":CODE}`.
 */
export const EXIT_REFUSED = 3;

/** Why a command gave no report. */
export interface Failed {
  readonly error: string;
  readonly reason: string;
}

export interface Io {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
  /** The global `--format`; text without one. A command that prints one format ignores it. */
  readonly format?: OutputFormat;
  /** Whether `--workspace` or COORDINATION_KIT_WORKSPACE gave the root, which then must be a workspace. */
  readonly rootGiven?: boolean;
  /** The folder of the workspace that a command reports on, by its real path, for the JSON. */
  readonly workspace?: string;
  /** What the copy that handed this command over found: the workspace, and `nowhere`. */
  readonly found?: { readonly nowhere?: boolean; readonly root: string };
  /** Whether a line above the text of the command names the workspace. */
  readonly headed?: boolean;
  /** Whether no known workspace has what the command names, rather than only `workspace`. */
  readonly nowhere?: boolean;
  /** Outside a workspace, why a command that needs one is refused. */
  readonly outside?: () => Error;
  /** Takes the refusal or failure of a command in place of its line on stderr. */
  readonly failed?: (failure: Failed) => void;
}

/**
 * One problem or warning of a validation result. `subject` is the project or address it concerns;
 * `path` is relative to that project's directory, or to the root without a subject, and `line` is
 * its 1-based line when known.
 */
export interface Problem {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  readonly line?: number;
  readonly subject?: string;
}

export type OutputFormat = "json" | "text";

export type Handler = (io: Io, root: string, args: string[]) => number | Promise<number>;

/**
 * One line of JSON for stdout. An object starts with `schema`, its own value or 1, and the
 * `workspace`. Other values print as they are.
 */
function jsonLine(value: unknown, workspace: string | undefined): string {
  const body =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? { schema: 1, ...(workspace === undefined ? {} : { workspace }), ...value }
      : value;
  return `${JSON.stringify(body)}\n`;
}

/** A command's text: `out` for stdout and `err`, the causes of what it did not do, for stderr. */
export interface Rendered {
  readonly out: string;
  readonly err: string;
}

/**
 * Print a command's result: its text, or one JSON line for `--format json`, which holds the causes
 * the text prints on stderr.
 */
export function print<Result>(
  io: Io,
  result: Result,
  render: (result: Result) => string | Rendered,
): void {
  if (io.format === "json") {
    io.out(jsonLine(result, io.workspace));
    return;
  }
  const text = render(result);
  const { err, out } = typeof text === "string" ? { err: "", out: text } : text;
  if (out !== "") {
    io.out(out);
  }
  if (err !== "") {
    io.err(err);
  }
}
