import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, resolve, sep } from "node:path";

import workspacePackage from "../package.json" with { type: "json" };
import type {
  Env,
  RoleContract,
  Session,
  ToolCapability,
  ToolReport,
  ToolResult,
} from "./types.ts";

const coordinationKit = "@andornaut/coordination-kit";
const deliveryKit = "@andornaut/delivery-kit";
const coordinationPeer = workspacePackage.peerDependencies[coordinationKit];

interface InstalledPackage {
  name: string;
  version: string;
  bin?: Record<string, unknown>;
}

function installedPackage(root: string, name: string): InstalledPackage {
  const pkg: unknown = JSON.parse(
    readFileSync(resolve(root, "node_modules", name, "package.json"), "utf8"),
  );
  if (
    pkg === null ||
    typeof pkg !== "object" ||
    !("name" in pkg) ||
    pkg.name !== name ||
    !("version" in pkg) ||
    typeof pkg.version !== "string" ||
    !pkg.version
  ) {
    throw new Error("Invalid installed package metadata");
  }
  return pkg as InstalledPackage;
}

export function installedVersion(root: string, name: string): string | null {
  try {
    return installedPackage(root, name).version;
  } catch {
    return null;
  }
}

export interface KitVersions {
  launcherVersion: string;
  installed: {
    coordinationKit: string | null;
    deliveryKit: string | null;
    workspaceKit: string | null;
  };
  peerRanges: { coordinationKit: string; deliveryKit: string };
}

export function kitVersions(root: string): KitVersions {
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
  };
}

// A stable semantic version: no prerelease, no build and no leading zeros.
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareVersions(left: number[], right: number[]): number {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) {
      return difference;
    }
  }
  return 0;
}

/** Whether a stable version lies in a `>=A.B.C <D.E.F` peer range. */
export function inPeerRange(range: string, version: string): boolean {
  const bounds = /^>=(\d+\.\d+\.\d+) <(\d+\.\d+\.\d+)$/.exec(range);
  const parsed = stable.exec(version);
  if (!bounds || !parsed) {
    return false;
  }
  const numbers = (value: string) => value.split(".").map(Number);
  const current = parsed.slice(1).map(Number);
  return (
    compareVersions(current, numbers(bounds[1] ?? "")) >= 0 &&
    compareVersions(current, numbers(bounds[2] ?? "")) < 0
  );
}

/** Problems with the kits installed at the workspace root. */
export function kitProblems(kits: KitVersions): string[] {
  const problems = [];
  if (kits.installed.workspaceKit === null) {
    problems.push("Workspace Kit is not installed at the workspace root");
  }
  for (const [kit, label] of [
    ["coordinationKit", "Coordination Kit"],
    ["deliveryKit", "Delivery Kit"],
  ] as const) {
    const version = kits.installed[kit];
    const range = kits.peerRanges[kit];
    if (version === null) {
      problems.push(`Workspace ${label} missing (peer range ${range})`);
    } else if (!inPeerRange(range, version)) {
      problems.push(`Workspace ${label} ${version} is outside the peer range ${range}`);
    }
  }
  return problems;
}

export function probeBinary(command: string, args: string[], env: Env = process.env): ToolResult {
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
  if (!executable) {
    return { status: "missing", reason: `${command} is not executable on PATH` };
  }
  try {
    const output = execFileSync(executable, args, {
      encoding: "utf8",
      maxBuffer: 4096,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
    const version = output.match(/\b\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?\b/)?.[0];
    return { status: "available", executable, ...(version ? { version } : {}) };
  } catch {
    return { status: "unavailable", reason: `${command} version probe failed or timed out` };
  }
}

/** A kit CLI found at the workspace root, or why none was. */
export interface InstalledCli {
  status: "available" | "missing";
  cli?: string;
  version?: string;
  reason?: string;
}

/** A kit package and the `bin` entry Workspace Kit runs. */
export interface KitCli {
  name: string;
  bin: string;
  label: string;
  /** The peer range the installed version must satisfy, when Workspace Kit enforces one. */
  range?: string;
}

export const coordinationCli: KitCli = {
  name: coordinationKit,
  bin: "coordination-kit",
  label: "Coordination Kit",
  range: coordinationPeer,
};

// `check` reports a Delivery Kit outside its peer range; runner calls do not enforce it.
export const deliveryCli: KitCli = {
  name: deliveryKit,
  bin: "delivery-kit",
  label: "Delivery Kit",
};

/** The CLI a kit installed at the workspace root declares in its package `bin`. */
export function installedCli(root: string, kit: KitCli): InstalledCli {
  const directory = resolve(root, "node_modules", kit.name);
  try {
    const pkg = installedPackage(root, kit.name);
    const bin = pkg.bin?.[kit.bin];
    if (
      (kit.range !== undefined && !inPeerRange(kit.range, pkg.version)) ||
      typeof bin !== "string" ||
      !bin ||
      isAbsolute(bin)
    ) {
      throw new Error("Unsupported installed CLI metadata");
    }
    const cli = resolve(directory, bin);
    if (!cli.startsWith(`${directory}${sep}`) || !statSync(cli).isFile()) {
      throw new Error("Invalid installed CLI path");
    }
    return { status: "available", cli, version: pkg.version };
  } catch {
    return {
      status: "missing",
      reason:
        kit.range === undefined
          ? `Workspace ${kit.label} CLI missing or invalid in ${directory}`
          : `Workspace ${kit.label} CLI missing or incompatible (stable peer range ${kit.range})`,
    };
  }
}

export function installedMessaging(root: string): InstalledCli {
  return installedCli(root, coordinationCli);
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The quoted shell command that runs a Coordination Kit CLI for a workspace root. */
export function cliCommand(cli: string, root: string): string {
  return `node ${shellQuote(cli)} --root ${shellQuote(root)}`;
}

/** The quoted shell command that runs the workspace's installed Coordination Kit CLI. */
export function coordinationCommand(root: string): string {
  const { cli, reason } = installedMessaging(root);
  if (cli === undefined) {
    throw new Error(reason);
  }
  return cliCommand(cli, root);
}

export interface RoleToolPorts {
  probe?: (command: string, args: string[]) => ToolResult;
  messaging?: (root: string) => InstalledCli;
}

export function roleTools(
  root: string,
  session: Pick<Session, "cwd" | "harness" | "role" | "worktree">,
  contract: Pick<RoleContract, "tools">,
  ports: RoleToolPorts = {},
): ToolReport {
  const probe = ports.probe ?? probeBinary;
  const messaging = (ports.messaging ?? installedMessaging)(root);
  const launch = {
    frontend: probe(session.harness, ["--version"]),
    tmux: probe("tmux", ["-V"]),
    flock: probe("flock", ["--version"]),
    messaging: { ...messaging, peerRange: coordinationPeer },
  };
  const launchIssues = Object.entries(launch)
    .filter(([, result]) => result.status !== "available")
    .map(([name, result]) => `${session.role}: ${name}: ${result.reason}`);
  const required = contract.tools.required;
  const desired = [...new Set([...required, ...contract.tools.whenNeeded])];
  const capabilities = desired.map((id): ToolCapability => {
    let result: ToolResult;
    if (id === "repository") {
      try {
        if (!statSync(session.cwd).isDirectory() || !statSync(session.worktree).isDirectory()) {
          throw new Error("Missing path");
        }
        result = { status: "available", reason: "Registered root and edit worktree exist" };
      } catch {
        result = { status: "missing", reason: "Registered root or edit worktree missing" };
      }
    } else if (id === "git") {
      result = probe("git", ["--version"]);
    } else if (["role-messaging", "registry", "delivery-observation"].includes(id)) {
      result = {
        ...messaging,
        reason:
          messaging.reason ??
          "Installed CLI metadata verified; native and resident state unverified",
      };
    } else if (id === "isolated-checks") {
      result = {
        ...probe("docker", ["--version"]),
        reason: "Docker CLI probe only; engine, isolation and task admission remain unverified",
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
