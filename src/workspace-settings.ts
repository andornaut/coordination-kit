import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { isObject } from "./coordination-cli.ts";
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

export function readWorkspaceSettings(
  root: string,
  readFile: ReadFile = readFileSync,
): WorkspaceSettings {
  const file = resolve(root, "workspace-kit.json");
  const legacyFile = resolve(root, "app-coordinator.json");
  if (existsSync(legacyFile)) {
    throw new Error(`${legacyFile}: rename to workspace-kit.json`);
  }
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

function parseSettings(root: string, file: string, metadata: unknown): WorkspaceSettings {
  if (!isObject(metadata)) {
    throw new Error(`${file}: expected an object`);
  }
  const { delivery, schema, sessions = {} } = metadata;
  if (schema !== undefined && schema !== 1) {
    throw new Error(`${file}: unsupported schema`);
  }
  const nested = Object.hasOwn(metadata, "delivery");
  if (nested) {
    if (
      Object.hasOwn(metadata, "deliveryStartup") ||
      Object.hasOwn(metadata, "deliverySshAgent") ||
      Object.hasOwn(metadata, "deliveryNotify")
    ) {
      throw new Error(`${file}: mixed flat and nested delivery settings`);
    }
    if (schema !== 1) {
      throw new Error(`${file}: delivery requires schema 1`);
    }
    if (
      !isObject(delivery) ||
      Object.keys(delivery).some((key) => !["startup", "sshAgent", "notify"].includes(key))
    ) {
      throw new Error(`${file}: delivery must contain only startup, sshAgent and notify settings`);
    }
  }
  const source: Record<string, unknown> =
    nested && isObject(delivery)
      ? delivery
      : {
          notify: metadata.deliveryNotify,
          sshAgent: metadata.deliverySshAgent,
          startup: metadata.deliveryStartup,
        };
  const {
    notify: deliveryNotify = [],
    sshAgent: deliverySshAgent = "inherit",
    startup: deliveryStartup = "external",
  } = source;
  const startupField = nested ? "delivery.startup" : "deliveryStartup";
  const sshAgentField = nested ? "delivery.sshAgent" : "deliverySshAgent";
  const notifyField = nested ? "delivery.notify" : "deliveryNotify";
  if (
    !Array.isArray(deliveryNotify) ||
    !deliveryNotify.every((address) => typeof address === "string" && address.length > 0) ||
    new Set(deliveryNotify).size !== deliveryNotify.length
  ) {
    throw new Error(`${file}: ${notifyField} must be a list of distinct addresses`);
  }
  if (isObject(deliveryStartup)) {
    throw new Error(
      `${file}: ${startupField} is one value for the workspace's Delivery Kit runner, ` +
        `"coordinator" or "external", not a map of apps`,
    );
  }
  if (deliveryStartup !== "coordinator" && deliveryStartup !== "external") {
    throw new Error(`${file}: ${startupField} must be "coordinator" or "external"`);
  }
  if (
    deliverySshAgent !== "inherit" &&
    deliverySshAgent !== "checkout" &&
    deliverySshAgent !== "desktop"
  ) {
    throw new Error(`${file}: invalid ${sshAgentField}`);
  }
  if (!isObject(sessions)) {
    throw new Error(`${file}: sessions must be an object`);
  }
  if (Object.hasOwn(sessions, "roleAliases")) {
    throw new Error(`${file}: replace sessions.roleAliases with registered role keys`);
  }
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_.-]/g, "-");
  const {
    claudeChannel,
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
  const channel = optionalToken(claudeChannel, "Claude channel");
  return {
    sessions: {
      namespace,
      windows: windows as Record<string, string>,
      remoteControl,
      claudeRemoteControlTitlePrefix: titlePrefix,
      claudeModel: model,
      claudeChannel: channel,
    },
    deliveryStartup,
    deliverySshAgent,
    deliveryNotify: deliveryNotify as string[],
  };
}
