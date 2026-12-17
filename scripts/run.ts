// Process helpers for the build, contract and package scripts.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function isMain(url: string): boolean {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(url);
}

export function run(root: string, command: string, args: readonly string[]): void {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(command + " exited " + String(result.status ?? result.signal));
}

export function node(root: string, script: string, args: readonly string[] = []): void {
  run(root, process.execPath, [script, ...args]);
}

/** Cap test workers at four, the CPU limit of the check container. */
export function workerArguments(args: readonly string[]): string[] {
  for (const [index, arg] of args.entries()) {
    if (/^--(?:max|min)(?:Workers|Threads|Forks)(?:=|$)/.test(arg)) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[index + 1];
      if (value === undefined || !/^[1-4]$/.test(value))
        throw new Error("test workers must be an integer from one to four");
    }
  }
  return args.some((arg) => /^--maxWorkers(?:=|$)/.test(arg))
    ? [...args]
    : ["--maxWorkers=4", ...args];
}
