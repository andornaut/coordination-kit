// The kits that `init` installs: those that the root lacks, and this release's own versions in place of
// older ones. An upgrade needs every session and the root runner stopped, because it replaces their code.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import workspacePackage from "../../package.json" with { type: "json" };
import {
  installedCli,
  kitProblems,
  kitVersions,
  olderVersion,
  workspaceCli,
} from "./delivery/installedKits.ts";
import { operatorEnv, processFailure, runKit } from "./delivery/kitProcess.ts";
import { Refusal } from "./refusal.ts";
import { kitCommand, workspaceCommand } from "./panes/shellQuote.ts";
import type { Env, Json, Ports } from "./types.ts";
import { errorMessage, isObject, isText } from "./values.ts";
import { withLifecycleLock } from "./sessions/workspaceLifecycle.ts";

/** The release archive of each kit that a workspace needs, as this release was built and tested with. */
const ARCHIVES = {
  coordinationKit: workspacePackage.devDependencies["@andornaut/coordination-kit"],
  workspaceKit:
    "https://github.com/andornaut/workspace-kit/releases/download/" +
    `v${workspacePackage.version}/workspace-kit-${workspacePackage.version}.tgz`,
};

const PACKAGES = {
  coordinationKit: "coordination-kit",
  workspaceKit: "workspace-kit",
} as const;

/** The version that a package.json entry SPEC names: the archive of a release, or an exact version. */
const specVersion = (spec: unknown): string | null =>
  /(?:^|\/v)(\d+\.\d+\.\d+)(?:$|\/[^/]+\.tgz$)/.exec(String(spec))?.[1] ?? null;

interface Upgrade {
  kit: string;
  from: string;
  to: string;
}

export interface KitPlan {
  /** Whether npm has to run. */
  install: boolean;
  /** The archive that package.json is to name for each kit to add or replace. */
  archives: Record<string, string>;
  upgraded: Upgrade[];
}

/** What to install at ROOT, whose package.json is PACKAGE-JSON. Refuses a kit that has to stay and cannot. */
export function planKits(root: string, packageJson: Json | null): KitPlan {
  const kits = kitVersions(root);
  const named: Json = {
    ...(packageJson?.dependencies as Json | undefined),
    ...(packageJson?.devDependencies as Json | undefined),
  };
  const plan: KitPlan = { install: false, archives: {}, upgraded: [] };
  for (const key of ["coordinationKit", "workspaceKit"] as const) {
    if (kits.unreadable[key] !== undefined) {
      continue;
    }
    const kit = PACKAGES[key];
    const name = `@andornaut/${kit}`;
    const spec = named[name];
    const installed = kits.installed[key];
    const from = installed ?? specVersion(spec);
    const to = specVersion(ARCHIVES[key])!;
    if (from !== null && olderVersion(from, to)) {
      plan.archives[name] = ARCHIVES[key];
      plan.upgraded.push({ kit, from, to });
    } else if (installed === null && spec === undefined) {
      plan.archives[name] = ARCHIVES[key];
    } else if (from !== null && key === "workspaceKit" && olderVersion(to, from)) {
      throw new Refusal(
        "kit-unsupported",
        `${kit}: the root has version ${from}, which is newer than this one, ${to}. ` +
          `init does not downgrade it: run init of version ${from}`,
      );
    }
    plan.install ||= installed === null || name in plan.archives;
  }
  const upgraded = new Set(plan.upgraded.map(({ kit }) => kit));
  const wrong = kitProblems(kits, []).filter(
    ({ code, subject }) =>
      code !== "kit-missing" &&
      !upgraded.has(String(subject)) &&
      // npm decides whether the upgraded kits accept Delivery Kit, which init leaves alone.
      !(upgraded.size && code === "kit-unsupported" && subject === "delivery-kit"),
  );
  if (wrong.length) {
    const reason = wrong.map(({ message, subject }) => `${subject}: ${message}`).join("; ");
    throw new Refusal("kit-unsupported", reason);
  }
  return plan;
}

/** ENV without the caller's conversation and the options that npx passes to its children. */
function childEnv(env: Env): Env {
  const child = operatorEnv(env);
  delete child.npm_config_legacy_peer_deps;
  return child;
}

/** Install what the package.json at ROOT names. */
export function installKits(root: string, env: Env): void {
  const { error, status } = spawnSync(
    "npm",
    [
      ...["install", "--prefix", root, "--include=dev", "--strict-peer-deps", "--ignore-scripts"],
      ...["--no-audit", "--no-fund"],
    ],
    // Standard output holds only the report.
    { cwd: root, env: childEnv(env) as NodeJS.ProcessEnv, stdio: ["ignore", 2, 2] },
  );
  if (error || status !== 0) {
    throw new Error(
      error
        ? `npm did not run: ${error.message}`
        : `npm install failed with exit ${status}. Its message is above`,
    );
  }
}

/** The package.json TEXT, or a new one, with the kits ARCHIVES in place of its entries for them. */
function withArchives(text: string | undefined, archives: Record<string, string>): string {
  const packageJson = (text === undefined ? { private: true } : JSON.parse(text)) as Json;
  const indent = text === undefined ? 2 : (/^[ \t]+(?=")/m.exec(text)?.[0] ?? 2);
  for (const [name, archive] of Object.entries(archives)) {
    const { dependencies } = packageJson;
    const field =
      isObject(dependencies) && dependencies[name] !== undefined
        ? "dependencies"
        : "devDependencies";
    const entries = Object.entries({
      ...(packageJson[field] as Json | undefined),
      [name]: archive,
    });
    packageJson[field] = Object.fromEntries(
      entries.toSorted(([left], [right]) => left.localeCompare(right, "en")),
    );
  }
  return `${JSON.stringify(packageJson, null, indent)}\n`;
}

/** The states in which each release of Workspace Kit reports a session that does not run. */
const ENDED = new Set<unknown>(["dead", "missing", "stopped"]);

/** The `status` report of the Workspace Kit installed at ROOT, which fits its other kits and settings. */
function installedStatus(root: string, env: Env) {
  const args = ["status", "--format", "json", "--root", root];
  // It exits 1 over a problem or a source that it could not read, and still prints its report.
  const result = runKit(installedCli(root, workspaceCli), args, childEnv(env), 120000);
  let report: unknown;
  try {
    report = JSON.parse(result.stdout ?? "");
  } catch {
    throw new Error(`its status failed: ${processFailure(result)}`);
  }
  const { delivery, sessions } = isObject(report) ? report : {};
  const runner = isObject(delivery) ? delivery.runner : undefined;
  if (
    !isObject(delivery) ||
    !isObject(runner) ||
    !Array.isArray(sessions) ||
    !sessions.every((entry) => isObject(entry) && isText(entry.name) && isText(entry.state))
  ) {
    throw new Error("its status has an unexpected form");
  }
  if (!["not configured", "not running", "running"].includes(String(runner.status))) {
    const reason = isText(runner.reason) ? `: ${runner.reason}` : "";
    throw new Error(`the delivery runner is ${String(runner.status)}${reason}`);
  }
  return {
    managed: delivery.managed === true,
    runner: runner.status === "running",
    sessions: (sessions as Json[]).filter(({ state }) => !ENDED.has(state)),
  };
}

/** Refuse unless the Workspace Kit installed at ROOT, if any, reports no running session or runner. */
function assertStopped(root: string, env: Env): void {
  if (kitVersions(root).installed.workspaceKit === null) {
    return;
  }
  const stopAll = workspaceCommand(root, "stop --all");
  const refuse = (code: string, reason: string, stop = stopAll) =>
    new Refusal(
      code,
      `${reason}. An upgrade replaces the kits that they use. ` +
        `In a terminal outside the sessions, run ${stop}, and then init again`,
    );
  let status: ReturnType<typeof installedStatus>;
  try {
    status = installedStatus(root, env);
  } catch (error) {
    throw refuse(
      "running-unknown",
      `The installed Workspace Kit does not say whether sessions or the delivery runner run: ${errorMessage(
        error,
      )}`,
    );
  }
  const { managed, runner, sessions } = status;
  if (sessions.length) {
    const names = sessions.map(({ name, state }) => `${String(name)} (${String(state)})`);
    throw refuse("workspace-running", `Sessions of this workspace run: ${names.join(", ")}`);
  }
  if (runner) {
    throw refuse(
      "workspace-running",
      "The delivery runner runs",
      managed ? stopAll : kitCommand(root, "delivery-kit", "runner stop"),
    );
  }
}

/** Run npm for PLAN, and return the files that this changes. A failure leaves them as they were. */
function install(ports: Ports, root: string, { archives }: KitPlan, env: Env): string[] {
  const files = ["package.json", "package-lock.json"].map((name) => join(root, name));
  const before = files.map((file) => (existsSync(file) ? readFileSync(file) : null));
  const changes = Object.keys(archives).length > 0;
  try {
    // Only for kits that package.json names does npm fail when Delivery Kit does not accept them. Given
    // them as arguments, it removes Delivery Kit and succeeds.
    if (changes) {
      writeFileSync(files[0]!, withArchives(before[0]?.toString(), archives));
    }
    (ports.installKits ?? installKits)(root, env);
  } catch (error) {
    files.forEach((file, index) => {
      const content = before[index];
      if (content == null) {
        rmSync(file, { force: true });
      } else {
        writeFileSync(file, content);
      }
    });
    throw new Error(`${errorMessage(error)}. package.json and package-lock.json are as they were`, {
      cause: error,
    });
  }
  return changes ? files : [];
}

/**
 * Install what PLAN says at ROOT, and return the changed files. An upgrade holds the lifecycle lock, so
 * that no session starts meanwhile.
 */
export function applyKits(ports: Ports, root: string, plan: KitPlan): string[] {
  const env = ports.env ?? process.env;
  if (!plan.upgraded.length) {
    return plan.install ? install(ports, root, plan, env) : [];
  }
  return withLifecycleLock({ stateDir: resolve(root, ".workspace-kit") }, () => {
    assertStopped(root, env);
    return install(ports, root, plan, env);
  });
}
