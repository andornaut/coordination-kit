// The kits installed at the workspace root: their versions, peer ranges and CLIs.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

import workspacePackage from "../package.json" with { type: "json" };
import { type Problem, problem } from "./problems.ts";
import { quote } from "./shell-quote.ts";

const coordinationKit = "@andornaut/coordination-kit";
const deliveryKit = "@andornaut/delivery-kit";
const coordinationPeer = workspacePackage.peerDependencies[coordinationKit];

/**
 * The interface of Coordination Kit that this version reads: its commands, output and exit codes. Its
 * package states the number, which changes when they change incompatibly.
 */
const COORDINATION_INTERFACE = 3;

interface InstalledPackage {
  name: string;
  version: string;
  coordinationKitInterface?: unknown;
  bin?: Record<string, unknown>;
}

/**
 * A package installed at the workspace root: its metadata, `missing` when its package.json does
 * not exist, or `unreadable` with `PATH: REASON` when the file exists but cannot be read or parsed,
 * or does not describe the package.
 */
type InstalledRead =
  | { status: "available"; pkg: InstalledPackage }
  | { status: "missing" }
  | { status: "unreadable"; reason: string };

function readInstalledPackage(root: string, name: string): InstalledRead {
  const path = resolve(root, "node_modules", name, "package.json");
  const unreadable = (reason: string): InstalledRead => ({
    status: "unreadable",
    reason: `${path}: ${reason}`,
  });
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return code === "ENOENT" ? { status: "missing" } : unreadable(code ?? message);
  }
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    return unreadable(`invalid JSON: ${(error as Error).message}`);
  }
  if (
    pkg === null ||
    typeof pkg !== "object" ||
    !("name" in pkg) ||
    pkg.name !== name ||
    !("version" in pkg) ||
    typeof pkg.version !== "string" ||
    !pkg.version
  ) {
    return unreadable(`not ${name} package metadata with a version`);
  }
  return { status: "available", pkg: pkg as InstalledPackage };
}

type KitKey = "coordinationKit" | "deliveryKit" | "workspaceKit";

interface KitVersions {
  launcherVersion: string;
  /** Each kit's installed version, `null` when it is missing or unreadable. */
  installed: Record<KitKey, string | null>;
  /** The interface number of the installed Coordination Kit, `null` when it states none. */
  coordinationInterface: number | null;
  /** `PATH: REASON` for each kit whose package.json exists but cannot be read. */
  unreadable: Partial<Record<KitKey, string>>;
  peerRanges: { coordinationKit: string; deliveryKit: string };
}

export function kitVersions(root: string): KitVersions {
  const installed: KitVersions["installed"] = {
    coordinationKit: null,
    deliveryKit: null,
    workspaceKit: null,
  };
  const unreadable: KitVersions["unreadable"] = {};
  let coordinationInterface: number | null = null;
  for (const [kit, name] of [
    ["coordinationKit", coordinationKit],
    ["deliveryKit", deliveryKit],
    ["workspaceKit", workspacePackage.name],
  ] as const) {
    const read = readInstalledPackage(root, name);
    if (read.status === "available") {
      installed[kit] = read.pkg.version;
      if (kit === "coordinationKit") {
        const stated = read.pkg.coordinationKitInterface;
        coordinationInterface = typeof stated === "number" ? stated : null;
      }
    } else if (read.status === "unreadable") {
      unreadable[kit] = read.reason;
    }
  }
  return {
    launcherVersion: workspacePackage.version,
    installed,
    coordinationInterface,
    unreadable,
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

/** Whether a stable version lies in a `>=A.B.C` or `>=A.B.C <D.E.F` peer range. */
function inPeerRange(range: string, version: string): boolean {
  const bounds = /^>=(\d+\.\d+\.\d+)(?: <(\d+\.\d+\.\d+))?$/.exec(range);
  const parsed = stable.exec(version);
  if (!bounds || !parsed) {
    return false;
  }
  const numbers = (value: string) => value.split(".").map(Number);
  const current = parsed.slice(1).map(Number);
  return (
    compareVersions(current, numbers(bounds[1] ?? "")) >= 0 &&
    (bounds[2] === undefined || compareVersions(current, numbers(bounds[2])) < 0)
  );
}

/**
 * Problems with the kits installed at the workspace root. A missing Delivery Kit is one only when
 * DELIVERY names what configures delivery; see deliverySources.
 */
export function kitProblems(kits: KitVersions, delivery: string[]): Problem[] {
  const problems = [];
  if (kits.unreadable.workspaceKit !== undefined) {
    problems.push(
      problem(
        "kit-unreadable",
        `install unreadable: ${kits.unreadable.workspaceKit}`,
        "workspace-kit",
      ),
    );
  } else if (kits.installed.workspaceKit === null) {
    problems.push(problem("kit-missing", "not installed at the workspace root", "workspace-kit"));
  }
  for (const [kit, label] of [
    ["coordinationKit", "coordination-kit"],
    ["deliveryKit", "delivery-kit"],
  ] as const) {
    const version = kits.installed[kit];
    const range = kits.peerRanges[kit];
    const unreadable = kits.unreadable[kit];
    if (unreadable !== undefined) {
      problems.push(problem("kit-unreadable", `install unreadable: ${unreadable}`, label));
    } else if (version === null) {
      if (kit === "coordinationKit" || delivery.length) {
        const needed =
          kit === "deliveryKit" ? `. Delivery is configured by ${delivery.join(", ")}` : "";
        const message = `not installed at the workspace root (peer range ${range})${needed}`;
        problems.push(problem("kit-missing", message, label));
      }
    } else if (!inPeerRange(range, version)) {
      problems.push(
        problem("kit-unsupported", `version ${version} is outside the peer range ${range}`, label),
      );
    } else if (kit === "coordinationKit" && kits.coordinationInterface !== COORDINATION_INTERFACE) {
      problems.push(
        problem(
          "kit-unsupported",
          `version ${version} has interface ${kits.coordinationInterface ?? "unknown"}, and ` +
            `Workspace Kit ${kits.launcherVersion} needs ${COORDINATION_INTERFACE}. Install versions that match`,
          label,
        ),
      );
    }
  }
  return problems;
}

/**
 * A kit CLI found at the workspace root, or why none was: `missing` for an absent, incompatible or
 * invalid install, `unreadable` when its package.json exists but cannot be read.
 */
export interface InstalledCli {
  status: "available" | "missing" | "unreadable";
  cli?: string;
  version?: string;
  reason?: string;
  /** The refusal code of a command that needs the kit. */
  code?: "kit-missing" | "kit-unreadable" | "kit-unsupported";
}

/** A kit package and the `bin` entry Workspace Kit runs. */
interface KitCli {
  name: string;
  bin: string;
  label: string;
  /** The peer range the installed version must satisfy, when Workspace Kit enforces one. */
  range?: string;
  /** The interface number that the installed package must state, when Workspace Kit enforces one. */
  interface?: number;
}

export const coordinationCli: KitCli = {
  name: coordinationKit,
  bin: "coordination-kit",
  label: "Coordination Kit",
  range: coordinationPeer,
  interface: COORDINATION_INTERFACE,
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
  const read = readInstalledPackage(root, kit.name);
  if (read.status === "unreadable") {
    return {
      status: "unreadable",
      code: "kit-unreadable",
      reason: `Workspace ${kit.label} install unreadable: ${read.reason}`,
    };
  }
  try {
    if (read.status === "missing") {
      throw new Error("Not installed");
    }
    const { pkg } = read;
    const bin = pkg.bin?.[kit.bin];
    if (
      (kit.range !== undefined && !inPeerRange(kit.range, pkg.version)) ||
      (kit.interface !== undefined && pkg.coordinationKitInterface !== kit.interface) ||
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
      code: read.status === "missing" ? "kit-missing" : "kit-unsupported",
      reason:
        kit.range === undefined
          ? `Workspace ${kit.label} CLI missing or invalid in ${directory}`
          : `Workspace ${kit.label} CLI missing or incompatible ` +
            `(stable peer range ${kit.range}, interface ${kit.interface})`,
    };
  }
}

export function installedMessaging(root: string): InstalledCli {
  return installedCli(root, coordinationCli);
}

const workspaceCli: KitCli = {
  name: workspacePackage.name,
  bin: "workspace-kit",
  label: "Workspace Kit",
};

/** The CLI of the Workspace Kit installed at ROOT, for a command that runs later. */
export const workspaceCliPath = (root: string): string =>
  resolve(root, "node_modules/@andornaut/workspace-kit/dist/cli.js");

/**
 * One line for each kit installed at ROOT: its purpose and its exact command. Delivery Kit has one only
 * when DELIVERY is configured.
 */
export function kitCommands(root: string, delivery: boolean): string[] {
  return (
    [
      [coordinationCli, "messages, questions and work items"],
      [workspaceCli, "start, stop, status and grouping of sessions"],
      ...(delivery ? ([[deliveryCli, "shipping"]] as const) : []),
    ] as const
  ).flatMap(([kit, purpose]) => {
    const { cli } = installedCli(root, kit);
    return cli === undefined
      ? []
      : [`${kit.label}, ${purpose}: node ${quote(cli)} --root ${quote(root)} help`];
  });
}

/** The versions of the kits installed at ROOT, in one line, with Delivery Kit's when DELIVERY is configured. */
export function kitVersionLine(root: string, delivery: boolean): string {
  const { coordinationKit, deliveryKit, workspaceKit } = kitVersions(root).installed;
  return [
    ["Coordination Kit", coordinationKit],
    ["Delivery Kit", delivery ? deliveryKit : null],
    ["Workspace Kit", workspaceKit],
  ]
    .flatMap(([label, version]) => (version ? [`${label} ${version}`] : []))
    .join(", ");
}
