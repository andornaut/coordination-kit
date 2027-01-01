import { spawnSync } from "node:child_process";

import { GIT_OBJECT_ID } from "../../core/ids.ts";
import { ForgeError, type ForgeRunner } from "./types.ts";

/** A GET of a forge API endpoint, parsed as JSON. */
export type Api = (endpoint: string) => unknown;

/** Stderr and failed stdout may contain credentials from a provider's debug mode. */
export const forgeRunner =
  (env: NodeJS.ProcessEnv): ForgeRunner =>
  (command, args) => {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      env,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    });
    if (result.error !== undefined && "code" in result.error && result.error.code === "ENOENT") {
      throw new ForgeError("forge-cli-unavailable");
    }
    if (result.error !== undefined || result.status !== 0) {
      throw new ForgeError("forge-request-failed");
    }
    return result.stdout;
  };

export function cliApi(command: "gh", hostname: string, run: ForgeRunner): Api {
  return (endpoint) => {
    let output;
    try {
      output = run(command, ["api", "--hostname", hostname, "--method", "GET", endpoint]);
    } catch (error) {
      throw error instanceof ForgeError ? error : new ForgeError("forge-request-failed");
    }
    try {
      return JSON.parse(output) as unknown;
    } catch {
      throw new ForgeError("forge-response-invalid");
    }
  };
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ForgeError("forge-response-invalid");
  }
  return value as Record<string, unknown>;
}

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new ForgeError("forge-response-invalid");
  }
  return value.map(object);
}

export function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ForgeError("forge-response-invalid");
  }
  return value;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function number(value: unknown): number {
  if (!positiveInteger(value)) {
    throw new ForgeError("forge-response-invalid");
  }
  return value;
}

export function isSha(value: unknown): value is string {
  return typeof value === "string" && GIT_OBJECT_ID.test(value);
}

export function pages(
  api: Api,
  endpoint: string,
  query: Readonly<Record<string, string>>,
  select: (payload: unknown) => unknown,
): Record<string, unknown>[] {
  const perPage = 100;
  const result: Record<string, unknown>[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const params = new URLSearchParams({ ...query, page: String(page), per_page: String(perPage) });
    const batch = rows(select(api(`${endpoint}?${params}`)));
    result.push(...batch);
    if (batch.length < perPage) {
      return result;
    }
  }
  throw new ForgeError("forge-response-invalid");
}
