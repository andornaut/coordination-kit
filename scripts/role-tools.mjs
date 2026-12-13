import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, resolve, sep } from "node:path";
import workspacePackage from "../package.json" with { type: "json" };

const coordinationKit = "@andornaut/coordination-kit";
const deliveryKit = "@andornaut/delivery-kit";
const coordinationPeer = workspacePackage.peerDependencies[coordinationKit];
const coordinationMajorLimit = Number(
  coordinationPeer.match(/<(\d+)(?:\.0\.0)?$/)?.[1],
);

function installedPackage(root, name) {
  const pkg = JSON.parse(
    readFileSync(resolve(root, "node_modules", name, "package.json"), "utf8"),
  );
  if (pkg.name !== name || typeof pkg.version !== "string" || !pkg.version)
    throw new Error("Invalid installed package metadata");
  return pkg;
}

export function installedVersion(root, name) {
  try {
    return installedPackage(root, name).version;
  } catch {
    return null;
  }
}

export function kitVersions(root) {
  return {
    launcherVersion: workspacePackage.version,
    installed: {
      coordinationKit: installedVersion(root, coordinationKit),
      deliveryKit: installedVersion(root, deliveryKit),
      workspaceKit: installedVersion(root, workspacePackage.name),
    },
    peerRanges: {
      coordinationKit: coordinationPeer,
      deliveryKit: workspacePackage.peerDependencies[deliveryKit],
    },
    deliveryKitOptional:
      workspacePackage.peerDependenciesMeta[deliveryKit].optional,
  };
}

export function probeBinary(command, args, env = process.env) {
  let executable;
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = resolve(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        executable = candidate;
        break;
      }
    } catch {
      // An absent or inaccessible PATH entry supplies no capability.
    }
  }
  if (!executable)
    return {
      status: "missing",
      reason: `${command} is not executable on PATH`,
    };
  try {
    const output = execFileSync(executable, args, {
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 4096,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const version = output.match(/\b\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?\b/)?.[0];
    return { status: "available", executable, ...(version ? { version } : {}) };
  } catch {
    return {
      status: "unavailable",
      reason: `${command} version probe failed or timed out`,
    };
  }
}

export function installedMessaging(root) {
  const directory = resolve(root, "node_modules", coordinationKit);
  try {
    const pkg = installedPackage(root, coordinationKit);
    const bin = pkg.bin?.["coordination-kit"];
    const major = Number(/^([1-9]\d*)\.\d+\.\d+$/.exec(pkg.version)?.[1]);
    if (
      // Older CLIs remain discoverable below the declared peer floor.
      !(major >= 3 && major < coordinationMajorLimit) ||
      !pkg.exports?.["./build/registry"] ||
      typeof bin !== "string" ||
      !bin ||
      isAbsolute(bin)
    )
      throw new Error("Unsupported installed CLI metadata");
    const cli = resolve(directory, bin);
    if (!cli.startsWith(`${directory}${sep}`) || !statSync(cli).isFile())
      throw new Error("Invalid installed CLI path");
    return { status: "available", cli, version: pkg.version };
  } catch {
    return {
      status: "missing",
      reason: `Workspace Coordination Kit CLI or registry export missing or incompatible (stable peer range ${coordinationPeer})`,
    };
  }
}

export function roleTools(root, slot, contract, ports = {}) {
  const probe = ports.probe ?? probeBinary;
  const messaging = (ports.messaging ?? installedMessaging)(root);
  const launch = {
    frontend: probe(slot.harness, ["--version"]),
    tmux: probe("tmux", ["-V"]),
    flock: probe("flock", ["--version"]),
    messaging: { ...messaging, peerRange: coordinationPeer },
  };
  const launchIssues = Object.entries(launch)
    .filter(([, result]) => result.status !== "available")
    .map(([name, result]) => `${slot.role}: ${name}: ${result.reason}`);
  const required = contract.tools.required;
  const desired = [...new Set([...required, ...contract.tools.whenNeeded])];
  const capabilities = desired.map((id) => {
    let result;
    if (id === "repository") {
      try {
        if (
          !statSync(slot.cwd).isDirectory() ||
          !statSync(slot.worktree).isDirectory()
        )
          throw new Error("Missing path");
        result = {
          status: "available",
          reason: "Registered root and edit worktree exist",
        };
      } catch {
        result = {
          status: "missing",
          reason: "Registered root or edit worktree missing",
        };
      }
    } else if (id === "git") {
      result = probe("git", ["--version"]);
    } else if (
      ["role-messaging", "registry", "delivery-observation"].includes(id)
    ) {
      result = {
        ...messaging,
        reason:
          messaging.reason ??
          "Installed public CLI/API metadata verified; native and resident state unverified",
      };
    } else if (id === "isolated-checks") {
      result = {
        ...probe("docker", ["--version"]),
        reason:
          "Docker CLI probe only; engine, isolation and task admission remain unverified",
      };
    } else {
      result = {
        status: "unavailable",
        reason:
          "Requires supported tools advertised by this conversation; native capabilities unknown",
      };
    }
    return { id, required: required.includes(id), ...result };
  });
  return {
    launch,
    launchIssues,
    capabilities,
    gaps: capabilities.filter((tool) => tool.status !== "available"),
    nativeCapabilities: "unknown",
  };
}
