// The kits installed at the workspace root: their versions and CLIs.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

import workspacePackage from "../../../package.json" with { type: "json" };
import { isRelease, olderVersion } from "../../core/cli/version.ts";
import { quote } from "../panes/shellQuote.ts";
import { type Problem, problem } from "../problems.ts";

const coordinationKit = "@andornaut/coordination-kit";
const deliveryKit = "@andornaut/delivery-kit";
const coordinationPeer = ">=32.2.0";
const deliveryRange = ">=31.0.0 <33.0.0";

/**
 * The interface of Coordination Kit that this version reads: its commands, output and exit codes. Its
 * package states the number, which changes when they change incompatibly.
 */
const COORDINATION_INTERFACE = 4;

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
    reason: `${path}: ${reason}`,
    status: "unreadable",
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
  return { pkg: pkg as InstalledPackage, status: "available" };
}

/** Whether a stable version lies in a `>=A.B.C` or `>=A.B.C <D.E.F` range. */
function inRange(range: string, version: string): boolean {
  const [, low = "", high] = /^>=(\S+)(?: <(\S+))?$/.exec(range) ?? [];
  return (
    isRelease(version) &&
    !olderVersion(version, low) &&
    (high === undefined || olderVersion(version, high))
  );
}

/**
 * What is wrong with the Delivery Kit installed at the workspace root, or null. A missing one is a problem
 * only when CONFIGURED-BY names what configures delivery; see deliverySources.
 */
export function deliveryKitProblem(root: string, configuredBy: string[]): Problem | null {
  const read = readInstalledPackage(root, deliveryKit);
  if (read.status === "unreadable") {
    return problem("kit-unreadable", `install unreadable: ${read.reason}`, "delivery-kit");
  }
  if (read.status === "missing") {
    const message =
      `not installed at the root (accepted versions ${deliveryRange}). ` +
      `Delivery is configured by ${configuredBy.join(", ")}`;
    return configuredBy.length ? problem("kit-missing", message, "delivery-kit") : null;
  }
  const { version } = read.pkg;
  const message = `version ${version} is outside the accepted versions ${deliveryRange}`;
  return inRange(deliveryRange, version)
    ? null
    : problem("kit-unsupported", message, "delivery-kit");
}

/** The path of a kit's CLI at the workspace root, or why there is none, with the code of a refusal. */
export type InstalledCli =
  { cli: string } | { code: "kit-missing" | "kit-unreadable" | "kit-unsupported"; reason: string };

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
  bin: "coordination-kit",
  interface: COORDINATION_INTERFACE,
  label: "Coordination Kit",
  name: coordinationKit,
  range: coordinationPeer,
};

// `check` reports a Delivery Kit outside its peer range; runner calls do not enforce it.
export const deliveryCli: KitCli = {
  bin: "delivery-kit",
  label: "Delivery Kit",
  name: deliveryKit,
};

/** The CLI a kit installed at the workspace root declares in its package `bin`. */
export function installedCli(root: string, kit: KitCli): InstalledCli {
  const directory = resolve(root, "node_modules", kit.name);
  const read = readInstalledPackage(root, kit.name);
  if (read.status === "unreadable") {
    return {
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
      (kit.range !== undefined && !inRange(kit.range, pkg.version)) ||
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
    return { cli };
  } catch {
    return {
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

export const workspaceCli: KitCli = {
  bin: "workspace-kit",
  label: "Workspace Kit",
  name: workspacePackage.name,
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
      ...(delivery ? ([[deliveryCli, "for delivery"]] as const) : []),
    ] as const
  ).flatMap(([kit, purpose]) => {
    const found = installedCli(root, kit);
    return "cli" in found
      ? [`${kit.label}, ${purpose}: node ${quote(found.cli)} --root ${quote(root)} help`]
      : [];
  });
}
