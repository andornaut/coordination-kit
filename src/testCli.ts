// The in-process CLI runner of the command tests.
import { main } from "./cli.ts";
import { REASONS } from "./commands/refusals.ts";

/** One run's exit code and output. */
export interface CliRun {
  readonly code: number;
  readonly err: string;
  readonly out: string;
  /** The output as JSON, or null when it is not JSON, such as help and usage text. */
  readonly json: Record<string, unknown> | null;
}

/** Run `argv` in process from `cwd` with `env`. */
export async function runCli(
  cwd: string,
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): Promise<CliRun> {
  let out = "";
  let err = "";
  const code = await main(
    { cwd, env, err: (text) => (err += text), out: (text) => (out += text) },
    argv,
  );
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(out) as Record<string, unknown>;
  } catch {
    // Not JSON.
  }
  return { code, err, json, out };
}

/** A runner of commands under `--workspace root` with `--format json`, from `cwd` with `env`. */
export function cliAt(
  root: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): (...argv: string[]) => Promise<CliRun> {
  return (...argv) => runCli(cwd, env, ["--workspace", root, "--format=json", ...argv]);
}

/** The text a successful command prints under `--workspace root`, from `cwd` with `env`. */
export function textAt(
  root: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): (...argv: string[]) => Promise<string> {
  return async (...argv) => {
    const { code, err, out } = await runCli(cwd, env, ["--workspace", root, ...argv]);
    if (code !== 0) {
      throw new Error(`exit ${code}: ${err}`);
    }
    return out;
  };
}

/** The refusal of a session that joined no role. */
export const CALLER_UNBOUND =
  '{"error":"caller-unbound","reason":"join a role first: session join ADDRESS, a name that session list prints"}\n';

/** The JSON refusal line of a code whose reason is the one `REASONS` gives. */
export function refusalLine(code: string): string {
  return `${JSON.stringify({ error: code, reason: REASONS[code] })}\n`;
}
