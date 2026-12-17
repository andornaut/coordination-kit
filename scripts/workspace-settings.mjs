import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const token = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function readWorkspaceSettings(root, readFile = readFileSync) {
  const file = resolve(root, "workspace-kit.json");
  const legacyFile = resolve(root, "app-coordinator.json");
  if (existsSync(legacyFile))
    throw new Error(`${legacyFile}: rename to workspace-kit.json`);
  let metadata;
  try {
    metadata = JSON.parse(readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return parseSettings(root, file, {});
  }
  return parseSettings(root, file, metadata);
}

function parseSettings(root, file, metadata) {
  if (!object(metadata)) throw new Error(`${file}: expected an object`);
  const { schema, sessions = {}, delivery } = metadata;
  if (schema !== undefined && schema !== 1)
    throw new Error(`${file}: unsupported schema`);
  const nested = Object.hasOwn(metadata, "delivery");
  if (nested) {
    if (
      Object.hasOwn(metadata, "deliveryStartup") ||
      Object.hasOwn(metadata, "deliverySshAgent") ||
      Object.hasOwn(metadata, "deliveryNotify")
    )
      throw new Error(`${file}: mixed flat and nested delivery settings`);
    if (schema !== 1) throw new Error(`${file}: delivery requires schema 1`);
    if (
      !object(delivery) ||
      Object.keys(delivery).some(
        (key) => !["startup", "sshAgent", "notify"].includes(key),
      )
    )
      throw new Error(
        `${file}: delivery must contain only startup, sshAgent and notify settings`,
      );
  }
  const {
    startup: deliveryStartup = "external",
    sshAgent: deliverySshAgent = "inherit",
    notify: deliveryNotify = [],
  } = nested
    ? delivery
    : {
        startup: metadata.deliveryStartup,
        sshAgent: metadata.deliverySshAgent,
        notify: metadata.deliveryNotify,
      };
  const startupField = nested ? "delivery.startup" : "deliveryStartup";
  const sshAgentField = nested ? "delivery.sshAgent" : "deliverySshAgent";
  const notifyField = nested ? "delivery.notify" : "deliveryNotify";
  if (
    !Array.isArray(deliveryNotify) ||
    !deliveryNotify.every(
      (address) => typeof address === "string" && address.length > 0,
    ) ||
    new Set(deliveryNotify).size !== deliveryNotify.length
  )
    throw new Error(
      `${file}: ${notifyField} must be a list of distinct addresses`,
    );
  if (object(deliveryStartup))
    throw new Error(
      `${file}: ${startupField} is one value for the workspace's Delivery Kit runner, "coordinator" or "external", not a map of apps`,
    );
  if (deliveryStartup !== "coordinator" && deliveryStartup !== "external")
    throw new Error(
      `${file}: ${startupField} must be "coordinator" or "external"`,
    );
  if (!["inherit", "checkout", "desktop"].includes(deliverySshAgent))
    throw new Error(`${file}: invalid ${sshAgentField}`);
  if (!object(sessions)) throw new Error(`${file}: sessions must be an object`);
  if (Object.hasOwn(sessions, "roleAliases"))
    throw new Error(
      `${file}: replace sessions.roleAliases with registered role keys`,
    );
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_.-]/g, "-");
  const {
    namespace = token.test(inferred) ? inferred : "workspace",
    windows = {},
    remoteControl = true,
    claudeRemoteControlTitlePrefix,
    claudeModel,
    claudeChannel,
  } = sessions;
  if (
    typeof namespace !== "string" ||
    !token.test(namespace) ||
    typeof remoteControl !== "boolean" ||
    !object(windows) ||
    !Object.values(windows).every(
      (name) => typeof name === "string" && token.test(name),
    )
  )
    throw new Error(`${file}: invalid session settings`);
  for (const [value, label] of [
    [claudeRemoteControlTitlePrefix, "Claude Remote Control title prefix"],
    [claudeModel, "Claude model"],
    [claudeChannel, "Claude channel"],
  ])
    if (
      value !== undefined &&
      (typeof value !== "string" || !token.test(value))
    )
      throw new Error(`${file}: invalid ${label}`);
  return {
    sessions: {
      namespace,
      windows,
      remoteControl,
      claudeRemoteControlTitlePrefix,
      claudeModel,
      claudeChannel,
    },
    deliveryStartup,
    deliverySshAgent,
    deliveryNotify,
  };
}
