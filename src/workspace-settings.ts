import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { isObject } from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import { TMUX_NAME, TMUX_NAME_RULE } from "./session-plan.ts";
import type { WorkspaceSettings } from "./types.ts";

const token = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

type ReadFile = (path: string, encoding: "utf8") => string;

/** workspace-kit.json is missing at the workspace root. */
export class ConfigMissing extends Refusal {
  constructor(path: string) {
    super("config-missing", `${path}: workspace configuration missing`, { path });
  }
}

/**
 * Read workspace-kit.json at the workspace root: `{schema: 3, tmux, claude, delivery}`. Every key
 * is optional except the schema.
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
  if (metadata.schema === 2 || Object.hasOwn(metadata, "sessions")) {
    throw new Error(
      `${file}: schema 2 and sessions are no longer supported; convert to schema 3: ` +
        'set "schema": 3, move sessions.namespace to tmux.namespace, ' +
        "sessions.claudeRemoteControl (or the older sessions.remoteControl) to " +
        "claude.remoteControl and sessions.claudeRemoteControlTitlePrefix to " +
        "claude.remoteControlTitlePrefix, then delete sessions with any other key, such as " +
        "sessions.windows or sessions.claudeModel. delivery is unchanged",
    );
  }
  if (metadata.schema !== 3) {
    throw new Error(`${file}: schema must be 3`);
  }
  if (Object.hasOwn(metadata, "briefs")) {
    throw new Error(
      `${file}: briefs is no longer supported; delete it. A session's brief text now comes ` +
        "from the Markdown briefs that Coordination Kit reports for the role: the optional app " +
        "brief <brief root>/<app id>.md, then the declared role's own brief " +
        "<brief root>/<role>.md, where briefRoot in coordination-kit.json names the brief " +
        "directory",
    );
  }
  const extra = unknownKeys(metadata, ["schema", "tmux", "claude", "delivery"]);
  if (extra.length) {
    throw new Error(`${file}: unknown settings ${extra.join(", ")}`);
  }
  const { claude = {}, delivery = {}, tmux = {} } = metadata;
  if (isObject(delivery) && Object.hasOwn(delivery, "sshAgent")) {
    throw new Error(
      `${file}: delivery.sshAgent is no longer supported; delete it. The runner always starts ` +
        "without SSH_AUTH_SOCK, so pushes use the repository's SSH configuration",
    );
  }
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
  if (!isObject(tmux) || unknownKeys(tmux, ["namespace"]).length) {
    throw new Error(`${file}: tmux must contain only namespace`);
  }
  // tmux session names follow one rule, so start accepts every name check accepts.
  const tmuxName = (value: unknown): value is string =>
    typeof value === "string" && TMUX_NAME.test(value);
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  const { namespace = tmuxName(inferred) ? inferred : "workspace" } = tmux;
  if (!tmuxName(namespace)) {
    throw new Error(`${file}: invalid tmux.namespace: ${TMUX_NAME_RULE}`);
  }
  if (
    !isObject(claude) ||
    unknownKeys(claude, ["remoteControl", "remoteControlTitlePrefix"]).length
  ) {
    throw new Error(`${file}: claude must contain only remoteControl and remoteControlTitlePrefix`);
  }
  const { remoteControl = true, remoteControlTitlePrefix } = claude;
  if (typeof remoteControl !== "boolean") {
    throw new Error(`${file}: claude.remoteControl must be true or false`);
  }
  if (
    remoteControlTitlePrefix !== undefined &&
    (typeof remoteControlTitlePrefix !== "string" || !token.test(remoteControlTitlePrefix))
  ) {
    throw new Error(
      `${file}: invalid claude.remoteControlTitlePrefix: start with a letter or digit and use ` +
        "letters, digits, dots, hyphens or underscores",
    );
  }
  return {
    tmux: { namespace },
    claude: { remoteControl, remoteControlTitlePrefix },
    deliveryManaged: managed,
    deliveryNotify: notify as string[],
  };
}
