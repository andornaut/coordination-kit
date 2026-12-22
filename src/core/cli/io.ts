// Shared command contract: exit codes, process I/O and handler shape. `fail` in
// src/commands/args.ts applies the exit codes to errors.
export const EXIT_OK = 0;
/** Problems reported after the output, or an unexpected or transient failure a retry may clear. */
export const EXIT_INVALID = 1;
/** Bad arguments. */
export const EXIT_USAGE = 2;
/** Refused: one stderr line holding a JSON object `{"error":CODE}`. */
export const EXIT_REFUSED = 3;

export interface Io {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
  /** The global `--format`; text without one. A command that prints one format ignores it. */
  readonly format?: OutputFormat;
}

/**
 * One problem or warning of a validation result. `subject` is the app or address it concerns;
 * `path` is relative to that app's directory, or to the root without a subject, and `line` is its
 * 1-based line when known.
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
 * One line of JSON for stdout. An object starts with `schema`: its own value, else 1. Other values
 * print as they are.
 */
export function jsonLine(value: unknown): string {
  const body =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? { schema: 1, ...value }
      : value;
  return `${JSON.stringify(body)}\n`;
}

/** Print a command's result: its text, or one JSON line for `--format json`. */
export function print<Result>(io: Io, result: Result, render: (result: Result) => string): void {
  io.out(io.format === "json" ? jsonLine(result) : render(result));
}
