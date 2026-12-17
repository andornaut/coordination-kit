import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const token = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Read the app IDs and paths Workspace Kit needs from coordination-kit.json.
 * Coordination Kit validates the rest of the file whenever its CLI runs.
 */
export function loadLayout(root, readFile = readFileSync) {
  const configFile = resolve(root, "coordination-kit.json");
  let source;
  try {
    source = JSON.parse(readFile(configFile, "utf8"));
  } catch (error) {
    throw new Error(
      `${configFile}: ${error.code === "ENOENT" ? "missing" : error.message}`,
    );
  }
  const varDir = resolve(root, ".coordination-kit");
  return {
    root,
    configFile,
    config: { apps: appPaths(configFile, source) },
    varDir,
    handoffsDir: resolve(varDir, "handoffs"),
  };
}

function appPaths(file, source) {
  if (object(source) && object(source.project)) {
    const { id } = source.project;
    if (typeof id !== "string" || !token.test(id))
      throw new Error(`${file}: invalid project id`);
    // A standalone project is its own delivery lane only when it declares events.
    return source.events === undefined ? {} : { [id]: { path: "." } };
  }
  if (!object(source) || !object(source.apps))
    throw new Error(`${file}: declare canonical apps or project configuration`);
  return Object.fromEntries(
    Object.entries(source.apps).map(([id, app]) => {
      if (!object(app) || typeof app.path !== "string" || !app.path)
        throw new Error(`${file}: invalid path for app ${id}`);
      return [id, { path: app.path }];
    }),
  );
}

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
      Object.hasOwn(metadata, "deliverySshAgent")
    )
      throw new Error(`${file}: mixed flat and nested delivery settings`);
    if (schema !== 1) throw new Error(`${file}: delivery requires schema 1`);
    if (
      !object(delivery) ||
      Object.keys(delivery).some(
        (key) => !["startup", "sshAgent"].includes(key),
      )
    )
      throw new Error(
        `${file}: delivery must contain only startup and sshAgent settings`,
      );
  }
  const {
    startup: deliveryStartup = {},
    sshAgent: deliverySshAgent = "inherit",
  } = nested
    ? delivery
    : {
        startup: metadata.deliveryStartup,
        sshAgent: metadata.deliverySshAgent,
      };
  const startupField = nested ? "delivery.startup" : "deliveryStartup";
  const sshAgentField = nested ? "delivery.sshAgent" : "deliverySshAgent";
  if (!object(deliveryStartup))
    throw new Error(`${file}: ${startupField} must be an object`);
  for (const [app, mode] of Object.entries(deliveryStartup)) {
    if (mode !== "coordinator" && mode !== "external")
      throw new Error(`${file}: invalid delivery startup mode for ${app}`);
  }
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
  };
}
