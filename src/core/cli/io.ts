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
}

export type Handler = (io: Io, root: string, args: string[]) => number | Promise<number>;
