// The kits installed at the workspace root: their versions, peer ranges and CLIs.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

import workspacePackage from "../package.json" with { type: "json" };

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
