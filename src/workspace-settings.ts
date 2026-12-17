import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { isObject } from "./coordination-cli.ts";
import { type Catalog, validateCatalog } from "./role-catalog.ts";
import type { WorkspaceSettings } from "./types.ts";

const token = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

type ReadFile = (path: string, encoding: "utf8") => string;

/** workspace-kit.json is missing at the workspace root. The CLI exits 3 for it. */
export class ConfigMissing extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path}: workspace configuration missing`);
    this.path = path;
  }
}

/**
 * Read workspace-kit.json at the workspace root: `{schema: 2, sessions, delivery,
 * roles}`. Every key is optional except the schema.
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

/** The role catalog, the `roles` value of workspace-kit.json. */
export function loadCatalog(root: string, readFile?: ReadFile): Catalog {
  return validateCatalog(readWorkspaceSettings(root, readFile).roles);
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
  const extra = unknownKeys(metadata, ["schema", "sessions", "delivery", "roles"]);
  if (extra.length) {
    throw new Error(`${file}: unknown settings ${extra.join(", ")}`);
  }
  const { delivery = {}, roles = { schema: 1 }, sessions = {} } = metadata;
  if (!isObject(delivery) || unknownKeys(delivery, ["managed", "notify", "sshAgent"]).length) {
    throw new Error(`${file}: delivery must contain only managed, notify and sshAgent`);
  }
  const { managed = false, notify = [], sshAgent = "inherit" } = delivery;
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
  if (sshAgent !== "inherit" && sshAgent !== "checkout" && sshAgent !== "desktop") {
    throw new Error(`${file}: delivery.sshAgent must be "inherit", "checkout" or "desktop"`);
  }
  if (!isObject(sessions)) {
    throw new Error(`${file}: sessions must be an object`);
  }
  const extraSessions = unknownKeys(sessions, [
    "namespace",
    "windows",
    "remoteControl",
    "claudeRemoteControlTitlePrefix",
    "claudeModel",
  ]);
  if (extraSessions.length) {
    throw new Error(`${file}: unknown session settings ${extraSessions.join(", ")}`);
  }
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_.-]/g, "-");
  const {
    claudeModel,
    claudeRemoteControlTitlePrefix,
    namespace = token.test(inferred) ? inferred : "workspace",
    remoteControl = true,
    windows = {},
  } = sessions;
  if (
    typeof namespace !== "string" ||
    !token.test(namespace) ||
    typeof remoteControl !== "boolean" ||
    !isObject(windows) ||
    !Object.values(windows).every((name) => typeof name === "string" && token.test(name))
  ) {
    throw new Error(`${file}: invalid session settings`);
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
  const model = optionalToken(claudeModel, "Claude model");
  try {
    validateCatalog(roles);
  } catch (error) {
    throw new Error(`${file}: roles: ${(error as Error).message}`, { cause: error });
  }
  return {
    sessions: {
      namespace,
      windows: windows as Record<string, string>,
      remoteControl,
      claudeRemoteControlTitlePrefix: titlePrefix,
      claudeModel: model,
    },
    deliveryManaged: managed,
    deliverySshAgent: sshAgent,
    deliveryNotify: notify as string[],
    roles,
  };
}
