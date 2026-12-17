import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { isObject } from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import { type Catalog, validateCatalog } from "./role-catalog.ts";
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
 * Read workspace-kit.json at the workspace root: `{schema: 2, sessions, delivery,
 * briefs}`. Every key is optional except the schema.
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
    throw error;
  }
  return parseSettings(root, file, metadata);
}

/** The role catalog, the `briefs` value of workspace-kit.json. */
export function loadCatalog(root: string, readFile?: ReadFile): Catalog {
  return validateCatalog(readWorkspaceSettings(root, readFile).briefs);
}

function unknownKeys(value: Record<string, unknown>, known: string[]): string[] {
  return Object.keys(value).filter((key) => !known.includes(key));
}

function parseSettings(root: string, file: string, metadata: unknown): WorkspaceSettings {
  if (!isObject(metadata)) {
    throw new Error(`${file}: expected an object`);
  }
  if (metadata.schema !== 2) {
    throw new Error(`${file}: schema must be 2`);
  }
  const extra = unknownKeys(metadata, ["schema", "sessions", "delivery", "briefs"]);
  if (extra.length) {
    throw new Error(`${file}: unknown settings ${extra.join(", ")}`);
  }
  const { briefs = {}, delivery = {}, sessions = {} } = metadata;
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
  if (!isObject(sessions)) {
    throw new Error(`${file}: sessions must be an object`);
  }
  if (Object.hasOwn(sessions, "windows")) {
    throw new Error(
      `${file}: sessions.windows is no longer supported; delete it. Session names now come ` +
        "from each app's short name in coordination-kit.json (apps[].short)",
    );
  }
  if (Object.hasOwn(sessions, "remoteControl")) {
    throw new Error(
      `${file}: sessions.remoteControl is no longer supported; rename it to ` +
        "sessions.claudeRemoteControl, which controls only Claude Remote Control",
    );
  }
  if (Object.hasOwn(sessions, "claudeModel")) {
    throw new Error(
      `${file}: sessions.claudeModel is no longer supported; delete it. Choose the model ` +
        "in Claude's own settings or with /model",
    );
  }
  const extraSessions = unknownKeys(sessions, [
    "namespace",
    "claudeRemoteControl",
    "claudeRemoteControlTitlePrefix",
  ]);
  if (extraSessions.length) {
    throw new Error(`${file}: unknown session settings ${extraSessions.join(", ")}`);
  }
  // tmux session names follow one rule, so start accepts every name check accepts.
  const tmuxName = (value: unknown): value is string =>
    typeof value === "string" && TMUX_NAME.test(value);
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  const {
    claudeRemoteControl = true,
    claudeRemoteControlTitlePrefix,
    namespace = tmuxName(inferred) ? inferred : "workspace",
  } = sessions;
  if (typeof claudeRemoteControl !== "boolean") {
    throw new Error(`${file}: sessions.claudeRemoteControl must be true or false`);
  }
  if (!tmuxName(namespace)) {
    throw new Error(`${file}: invalid sessions.namespace: ${TMUX_NAME_RULE}`);
  }
  const optionalToken = (value: unknown, label: string): string | undefined => {
    if (value !== undefined && (typeof value !== "string" || !token.test(value))) {
      throw new Error(`${file}: invalid ${label}`);
    }
    return value;
  };
  const titlePrefix = optionalToken(
    claudeRemoteControlTitlePrefix,
    "Claude Remote Control title prefix",
  );
  try {
    validateCatalog(briefs);
  } catch (error) {
    throw new Error(`${file}: briefs: ${(error as Error).message}`, { cause: error });
  }
  return {
    sessions: {
      namespace,
      claudeRemoteControl,
      claudeRemoteControlTitlePrefix: titlePrefix,
    },
    deliveryManaged: managed,
    deliveryNotify: notify as string[],
    briefs,
  };
}
