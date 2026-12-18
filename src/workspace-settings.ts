import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { isObject } from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import { TMUX_NAME, TMUX_NAME_RULE } from "./session-plan.ts";
import type { WorkspaceSettings } from "./types.ts";

type ReadFile = (path: string, encoding: "utf8") => string;

/** workspace-kit.json is missing at the workspace root. */
export class ConfigMissing extends Refusal {
  constructor(path: string) {
    super("config-missing", `${path}: workspace configuration missing`, { path });
  }
}

/**
 * Read workspace-kit.json at the workspace root: `{schema: 4, namespace, claude, delivery}`. Every
 * key is optional except the schema.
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
      throw new Error(`${file}: invalid JSON: ${error.message}`, { cause: error });
    }
    throw error;
  }
  return parseSettings(root, file, metadata);
}

function unknownKeys(value: Record<string, unknown>, known: string[]): string[] {
  return Object.keys(value).filter((key) => !known.includes(key));
}

function parseSettings(root: string, file: string, metadata: unknown): WorkspaceSettings {
  if (!isObject(metadata)) {
    throw new Error(`${file}: expected an object`);
  }
  if (metadata.schema !== 4) {
    throw new Error(`${file}: schema must be 4`);
  }
  const extra = unknownKeys(metadata, ["schema", "namespace", "claude", "delivery"]);
  if (extra.length) {
    throw new Error(`${file}: unknown settings ${extra.join(", ")}`);
  }
  const { claude = {}, delivery = {} } = metadata;
  if (!isObject(delivery) || unknownKeys(delivery, ["managed", "notify"]).length) {
    throw new Error(`${file}: delivery must contain only managed and notify`);
  }
  const { managed = false, notify = [] } = delivery;
  if (typeof managed !== "boolean") {
    throw new Error(`${file}: delivery.managed must be true or false`);
  }
  if (
    !Array.isArray(notify) ||
    !notify.every((address) => typeof address === "string" && address.length > 0) ||
    new Set(notify).size !== notify.length
  ) {
    throw new Error(`${file}: delivery.notify must be a list of distinct addresses`);
  }
  // tmux session names follow one rule, so start accepts every name check accepts.
  const tmuxName = (value: unknown): value is string =>
    typeof value === "string" && TMUX_NAME.test(value);
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  const { namespace = tmuxName(inferred) ? inferred : "workspace" } = metadata;
  if (!tmuxName(namespace)) {
    throw new Error(`${file}: invalid namespace: ${TMUX_NAME_RULE}`);
  }
  if (!isObject(claude) || unknownKeys(claude, ["remoteControl"]).length) {
    throw new Error(`${file}: claude must contain only remoteControl`);
  }
  const { remoteControl = true } = claude;
  if (typeof remoteControl !== "boolean") {
    throw new Error(`${file}: claude.remoteControl must be true or false`);
  }
  return {
    namespace,
    claude: { remoteControl },
    deliveryManaged: managed,
    deliveryNotify: notify as string[],
  };
}
