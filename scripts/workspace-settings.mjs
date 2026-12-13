import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const token = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function readWorkspaceSettings(root, readFile = readFileSync) {
  const file = resolve(root, "workspace-kit.json");
  let metadata;
  try {
    metadata = JSON.parse(readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const legacyFile = resolve(root, "app-coordinator.json");
    try {
      readFile(legacyFile, "utf8");
    } catch (legacyError) {
      if (legacyError.code !== "ENOENT") throw legacyError;
      return parseSettings(root, file, {});
    }
    throw new Error(`${legacyFile}: rename to workspace-kit.json`);
  }
  return parseSettings(root, file, metadata);
}

function parseSettings(root, file, metadata) {
  if (!object(metadata)) throw new Error(`${file}: expected an object`);
  const {
    sessions = {},
    deliveryStartup = {},
    deliverySshAgent = "inherit",
  } = metadata;
  if (!object(deliveryStartup))
    throw new Error(`${file}: deliveryStartup must be an object`);
  for (const [app, mode] of Object.entries(deliveryStartup)) {
    if (mode !== "coordinator" && mode !== "external")
      throw new Error(`${file}: invalid delivery startup mode for ${app}`);
  }
  if (!["inherit", "checkout", "desktop"].includes(deliverySshAgent))
    throw new Error(`${file}: invalid deliverySshAgent`);
  if (!object(sessions)) throw new Error(`${file}: sessions must be an object`);
  const inferred = basename(root).replaceAll(/[^A-Za-z0-9_.-]/g, "-");
  const {
    namespace = token.test(inferred) ? inferred : "workspace",
    windows = {},
    roleAliases = {},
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
    ) ||
    !object(roleAliases) ||
    !Object.values(roleAliases).every(
      (role) => typeof role === "string" && role.trim(),
    )
  )
    throw new Error(`${file}: invalid session settings`);
  if (
    claudeRemoteControlTitlePrefix !== undefined &&
    (typeof claudeRemoteControlTitlePrefix !== "string" ||
      !token.test(claudeRemoteControlTitlePrefix))
  )
    throw new Error(`${file}: invalid Claude Remote Control title prefix`);
  if (
    claudeModel !== undefined &&
    (typeof claudeModel !== "string" || !token.test(claudeModel))
  )
    throw new Error(`${file}: invalid Claude model`);
  if (
    claudeChannel !== undefined &&
    (typeof claudeChannel !== "string" || !token.test(claudeChannel))
  )
    throw new Error(`${file}: invalid Claude channel`);
  return {
    sessions: {
      namespace,
      windows,
      roleAliases,
      remoteControl,
      claudeRemoteControlTitlePrefix,
      claudeModel,
      claudeChannel,
    },
    deliveryStartup,
    deliverySshAgent,
  };
}
