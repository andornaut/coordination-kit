import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { Refusal } from "./refusal.ts";
import { TMUX_NAME, TMUX_NAME_RULE } from "./session-plan.ts";
import type { LaunchMode, WorkspaceSettings } from "./types.ts";
import { isObject } from "./values.ts";

/** The schema of workspace-kit.json that this version reads and `init` writes. */
export const SETTINGS_SCHEMA = 6;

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
 * Read workspace-kit.json at the workspace root: `{schema: 6, tmuxSessionSuffix,
 * stopTimeoutSeconds, harnesses: {claude, codex, mistral, pi-roam}, delivery}`.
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

const LAUNCH_MODES: readonly unknown[] = ["bypass", "auto"] satisfies LaunchMode[];

function launchMode(file: string, harness: string, mode: unknown = "auto"): LaunchMode {
  if (!LAUNCH_MODES.includes(mode)) {
    throw new ConfigInvalid(file, `harnesses.${harness}.mode must be bypass or auto`);
  }
  return mode as LaunchMode;
}

function parseSettings(root: string, file: string, metadata: unknown): WorkspaceSettings {
  if (!isObject(metadata)) {
    throw new ConfigInvalid(file, `expected an object`);
  }
  if (metadata.schema !== SETTINGS_SCHEMA) {
    throw new ConfigInvalid(file, `schema must be ${SETTINGS_SCHEMA}`);
  }
  const extra = unknownKeys(metadata, [
    "schema",
    "tmuxSessionSuffix",
    "stopTimeoutSeconds",
    "harnesses",
    "delivery",
  ]);
  if (extra.length) {
    throw new ConfigInvalid(file, `unknown settings ${extra.join(", ")}`);
  }
  const { delivery = {}, harnesses = {} } = metadata;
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
  if (
    !isObject(harnesses) ||
    unknownKeys(harnesses, ["claude", "codex", "mistral", "pi-roam"]).length
  ) {
    throw new ConfigInvalid(file, `harnesses must contain only claude, codex, mistral and pi-roam`);
  }
  const { claude = {}, codex = {}, mistral = {}, "pi-roam": piRoam = {} } = harnesses;
  if (!isObject(claude) || unknownKeys(claude, ["mode", "remoteControl"]).length) {
    throw new ConfigInvalid(file, `harnesses.claude must contain only mode and remoteControl`);
  }
  const { remoteControl = false } = claude;
  if (typeof remoteControl !== "boolean") {
    throw new ConfigInvalid(file, `harnesses.claude.remoteControl must be true or false`);
  }
  if (!isObject(codex) || unknownKeys(codex, ["mode"]).length) {
    throw new ConfigInvalid(file, `harnesses.codex must contain only mode`);
  }
  if (!isObject(mistral) || unknownKeys(mistral, ["mode"]).length) {
    throw new ConfigInvalid(file, `harnesses.mistral must contain only mode`);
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
    claude: { mode: launchMode(file, "claude", claude.mode), remoteControl },
    codex: { mode: launchMode(file, "codex", codex.mode) },
    mistral: { mode: launchMode(file, "mistral", mistral.mode) },
    pi: { mode: "bypass" },
    "pi-roam": { mode: "bypass", server },
    deliveryManaged: managed,
    deliveryNotify: notify as string[],
  };
}
