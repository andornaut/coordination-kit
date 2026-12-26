import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { Refusal } from "./refusal.ts";
import { TMUX_NAME, TMUX_NAME_RULE } from "./sessions/plan.ts";
import type { PermissionMode, WorkspaceSettings } from "./types.ts";
import { isObject } from "./values.ts";

/** The schema of workspace-kit.json that this version reads and `init` writes. */
export const SETTINGS_SCHEMA = 7;

type ReadFile = (path: string, encoding: "utf8") => string;

/** workspace-kit.json is missing at the workspace root. */
export class ConfigMissing extends Refusal {
  constructor(path: string) {
    super("config-missing", `${path}: workspace configuration missing`, { path });
  }
}

/** workspace-kit.json has a value that Workspace Kit does not accept. */
class ConfigInvalid extends Refusal {
  constructor(path: string, reason: string) {
    super("config-invalid", `${path}: ${reason}`, { path });
  }
}

/**
 * Read workspace-kit.json at the workspace root: `{schema: 7, mode, tmuxSessionSuffix,
 * stopTimeoutSeconds, harnesses: {claude, pi-roam}, delivery}`.
 * Every key is optional except the schema.
 */
export function readWorkspaceSettings(
  root: string,
  readFile: ReadFile = readFileSync,
): WorkspaceSettings {
  const file = resolve(root, "workspace-kit.json");
  let metadata: unknown;
  try {
    metadata = JSON.parse(readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigMissing(file);
    }
    if (error instanceof SyntaxError) {
      throw new ConfigInvalid(file, `invalid JSON: ${error.message}`);
    }
    throw error;
  }
  return parseSettings(root, file, metadata);
}

function unknownKeys(value: Record<string, unknown>, known: string[]): string[] {
  return Object.keys(value).filter((key) => !known.includes(key));
}

const isPermissionMode = (value: unknown): value is PermissionMode =>
  value === "bypass" || value === "auto";

function parseSettings(root: string, file: string, metadata: unknown): WorkspaceSettings {
  if (!isObject(metadata)) {
    throw new ConfigInvalid(file, `expected an object`);
  }
  if (metadata.schema !== SETTINGS_SCHEMA) {
    throw new ConfigInvalid(
      file,
      `schema must be ${SETTINGS_SCHEMA}, with one "mode" of bypass or auto at the top level, ` +
        "auto when omitted, and none in harnesses",
    );
  }
  const extra = unknownKeys(metadata, [
    "schema",
    "mode",
    "tmuxSessionSuffix",
    "stopTimeoutSeconds",
    "harnesses",
    "delivery",
  ]);
  if (extra.length) {
    throw new ConfigInvalid(file, `unknown settings ${extra.join(", ")}`);
  }
  const { delivery = {}, harnesses = {}, mode = "auto" } = metadata;
  if (!isPermissionMode(mode)) {
    throw new ConfigInvalid(file, `mode must be bypass or auto`);
  }
  if (!isObject(delivery) || unknownKeys(delivery, ["managed", "notify"]).length) {
    throw new ConfigInvalid(file, `delivery must contain only managed and notify`);
  }
  const { managed = false, notify = [] } = delivery;
  if (typeof managed !== "boolean") {
    throw new ConfigInvalid(file, `delivery.managed must be true or false`);
  }
  if (
    !Array.isArray(notify) ||
    !notify.every((address) => typeof address === "string" && address.length > 0) ||
    new Set(notify).size !== notify.length
  ) {
    throw new ConfigInvalid(file, `delivery.notify must be a list of distinct addresses`);
  }
  // tmux session names follow one rule, so start accepts every name check accepts.
  const tmuxName = (value: unknown): value is string =>
    typeof value === "string" && TMUX_NAME.test(value);
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  const { tmuxSessionSuffix = tmuxName(inferred) ? inferred : "workspace" } = metadata;
  if (!tmuxName(tmuxSessionSuffix)) {
    throw new ConfigInvalid(file, `invalid tmuxSessionSuffix: ${TMUX_NAME_RULE}`);
  }
  const { stopTimeoutSeconds = 60 } = metadata;
  if (
    typeof stopTimeoutSeconds !== "number" ||
    !Number.isInteger(stopTimeoutSeconds) ||
    stopTimeoutSeconds < 0 ||
    stopTimeoutSeconds > 3600
  ) {
    throw new ConfigInvalid(file, `stopTimeoutSeconds must be a whole number from 0 to 3600`);
  }
  if (!isObject(harnesses) || unknownKeys(harnesses, ["claude", "pi-roam"]).length) {
    throw new ConfigInvalid(file, `harnesses must contain only claude and pi-roam`);
  }
  const { claude = {}, "pi-roam": piRoam = {} } = harnesses;
  if (!isObject(claude) || unknownKeys(claude, ["remoteControl"]).length) {
    throw new ConfigInvalid(file, `harnesses.claude must contain only remoteControl`);
  }
  const { remoteControl = false } = claude;
  if (typeof remoteControl !== "boolean") {
    throw new ConfigInvalid(file, `harnesses.claude.remoteControl must be true or false`);
  }
  if (!isObject(piRoam) || unknownKeys(piRoam, ["server"]).length) {
    throw new ConfigInvalid(file, `harnesses.pi-roam must contain only server`);
  }
  const { server = "default" } = piRoam;
  if (typeof server !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(server)) {
    throw new ConfigInvalid(
      file,
      `harnesses.pi-roam.server must have only lower-case letters, digits, - and _`,
    );
  }
  return {
    tmuxSessionSuffix,
    stopTimeoutSeconds,
    mode,
    claude: { remoteControl },
    "pi-roam": { server },
    deliveryManaged: managed,
    deliveryNotify: notify as string[],
  };
}
