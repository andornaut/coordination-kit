import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { CONFIG_FILE_NAME } from "../../core/configuration/layout.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord, type Json } from "../../core/validate.ts";
import type { RoleEntry, SessionList } from "../coordination.ts";
import { normaliseProblems, type Problem, problem } from "../problems.ts";
import { Refusal } from "../refusal.ts";
import type { DkPort, Env, ProcessResult, SystemPorts, WorkspaceSettings } from "../types.ts";
import { deliveryCli, installedCli } from "./installedKits.ts";
import { kitRefusal, processFailure, runKit, runKitAsync } from "./kitProcess.ts";

// Delivery Kit takes the workspace root as an argument, so the environment carries no kit root,
// no SSH agent and never the caller's native session identity. Pushes use the repository's SSH
// configuration.
function runnerEnv(base: Env): Env {
  const env = withoutCaller(base);
  delete env.DELIVERY_KIT_ROOT;
  delete env.COORDINATION_KIT_WORKSPACE;
  delete env.SSH_AUTH_SOCK;
  return env;
}

/** Whether PATH may exist: only a missing entry is absent, and not one that cannot be read. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code));
  }
}

/** Where the delivery settings of ROOT are. */
const deliverySettings = (root: string): string =>
  `${resolve(root, CONFIG_FILE_NAME)}/launch/delivery`;

/**
 * What configures delivery at the workspace ROOT: the `launch.delivery` settings when they differ
 * from the defaults, and the delivery-kit.json of each project. Delivery Kit is an add-on: without
 * an entry here, no command calls or names it.
 */
export function deliverySources(
  root: string,
  { roles }: { roles: Record<string, Pick<RoleEntry, "cwd">> },
  settings: Pick<WorkspaceSettings, "deliveryManaged" | "deliveryNotify">,
): string[] {
  const directories = new Set(Object.values(roles).map(({ cwd }) => cwd));
  return [
    ...(settings.deliveryManaged || settings.deliveryNotify.length ? [deliverySettings(root)] : []),
    ...[...directories].map((cwd) => join(cwd, "delivery-kit.json")).filter(present),
  ];
}

/** A problem for each delivery.notify entry that is neither an address nor a project. */
export function notifyProblems(
  { projects, roles, root }: { projects: object; roles: object; root: string },
  notify: string[],
): Problem[] {
  return notify
    .filter((address) => !Object.hasOwn(roles, address) && !Object.hasOwn(projects, address))
    .map((address) =>
      problem(
        "notify-address-unknown",
        `no role or project ${address}`,
        `${deliverySettings(root)}/notify`,
      ),
    );
}

/** Fail on a delivery.notify entry that is neither an address nor a project. */
export function assertNotifyAddresses(sessionList: SessionList, notify: string[]): void {
  const [first] = notifyProblems(sessionList, notify);
  if (first) {
    throw new Error(`${first.subject}: ${first.message}`);
  }
}

const rootFlag = "--workspace";

/**
 * The arguments of every Delivery Kit call. `runner start` passes the complete notify set: without
 * addresses the runner has no other recipients.
 */
const dkCommand = {
  check: (root: string) => ["check", rootFlag, root],
  move: (from: string, to: string) => ["workspace", "move", to, rootFlag, from],
  start: (root: string, notify: string[]) => [
    "runner",
    "start",
    rootFlag,
    root,
    ...notify.flatMap((address) => ["--notify", address]),
  ],
  status: (root: string) => ["status", rootFlag, root],
  stop: (root: string) => ["runner", "stop", rootFlag, root],
};

/** The command words of Delivery Kit ARGS, such as `check` or `runner stop`. */
const commandName = (args: string[]) =>
  args.slice(0, args[0] === "runner" || args[0] === "workspace" ? 2 : 1).join(" ");

/** The problems and warnings that `delivery-kit check` reports, with the project ID as the subject of its own. */
interface DeliveryCheck {
  problems: Problem[];
  warnings: Problem[];
}

/**
 * Run `delivery-kit check --workspace ROOT` once. Throws when the call fails or prints no report, or one
 * whose problems do not match the exit: 0 without any, else 1. Delivery Kit also exits 1 on a runtime error,
 * with no report on stdout.
 */
export function deliveryCheck(ports: Pick<SystemPorts, "dk" | "env">, root: string): DeliveryCheck {
  const dk = ports.dk ?? workspaceDk(root, 30000);
  const result = dk(dkCommand.check(root), runnerEnv(ports.env ?? process.env));
  const report = result.error ? null : reportIn(result);
  const problems = normaliseProblems(report?.problems);
  const warnings = normaliseProblems(report?.warnings);
  if (problems === null || warnings === null || result.status !== (problems.length === 0 ? 0 : 1)) {
    throw new Error(
      processFailure(result, `unexpected delivery-kit check output (exit ${result.status})`),
    );
  }
  return { problems, warnings };
}

export interface RunnerResult {
  action: string;
  pid?: number;
  reason?: string;
  /** What Delivery Kit warned of at a start. */
  warnings?: Problem[];
}

/** Run the Delivery Kit installed at the workspace root. A missing install fails each call. */
export function workspaceDk(root: string, timeout = 300000): DkPort {
  return (args, env) =>
    runKit(installedCli(root, deliveryCli), ["--format", "json", ...args], env, timeout);
}

/** What `workspace move` of Delivery Kit reports. */
export interface DeliveryMove {
  /** Whether this call moved the state of Delivery Kit, or would without `dryRun`. */
  readonly moved: boolean;
  readonly warnings: readonly Problem[];
}

/**
 * Have the Delivery Kit installed at the workspace root AT move its state from FROM to TO. Returns null when
 * none is installed there. Its refusal is thrown with its own code.
 */
export function moveDelivery(
  base: Env,
  { at, from, to }: { readonly at: string; readonly from: string; readonly to: string },
  dryRun: boolean,
): DeliveryMove | null {
  if (!("cli" in installedCli(at, deliveryCli))) {
    return null;
  }
  const args = [...dkCommand.move(from, to), ...(dryRun ? ["--dry-run"] : [])];
  const result = workspaceDk(at)(args, runnerEnv(base));
  const refused = result.status === refusedExit ? kitRefusal(result) : null;
  if (refused !== null) {
    throw new Refusal(refused.error, refused.reason ?? "Delivery Kit gave no reason");
  }
  const { moved, warnings: raw } = dkReport(args, result, 1);
  const warnings = normaliseProblems(raw);
  if (typeof moved !== "boolean" || warnings === null) {
    throw unexpectedReport(args);
  }
  return { moved, warnings };
}

// Delivery Kit's refusal exit.
const refusedExit = 3;

/** The report with SCHEMA that RESULT printed, or null. */
function reportIn({ stdout }: ProcessResult, schema = 2): Json | null {
  try {
    const report: unknown = JSON.parse(stdout ?? "");
    return isRecord(report) && report.schema === schema ? report : null;
  } catch {
    return null;
  }
}

/** The problems of the command, the runner and the projects in the report that a failed RESULT printed. */
function reportedProblems(result: ProcessResult): string | undefined {
  const report = reportIn(result);
  const sources = [
    report,
    report?.runner,
    ...(Array.isArray(report?.projects) ? (report.projects as unknown[]) : []),
  ];
  const messages = sources.flatMap((source) =>
    (isRecord(source) ? (normaliseProblems(source.problems) ?? []) : []).map(
      ({ message, subject }) => (subject ? `${subject}: ${message}` : message),
    ),
  );
  return messages.length === 0 ? undefined : [...new Set(messages)].join("; ");
}

function dkFailure(args: string[], result: ProcessResult): Error {
  const reason = processFailure(result, reportedProblems(result));
  return new Error(`delivery-kit ${commandName(args)} failed: ${reason}`);
}

const unexpectedReport = (args: string[]): Error =>
  new Error(`delivery-kit ${commandName(args)} printed an unexpected report`);

/** The report that RESULT of the call ARGS printed. Throws when the call failed or printed another schema. */
function dkReport(args: string[], result: ProcessResult, schema?: number): Json {
  if (result.error || result.status !== 0) {
    throw dkFailure(args, result);
  }
  const report = reportIn(result, schema);
  if (report === null) {
    throw unexpectedReport(args);
  }
  return report;
}

export interface RunnerPorts {
  dk: DkPort;
  env: Env;
}

/** Start the workspace's runner, or keep the one that runs. Delivery Kit verifies its process and lock. */
export function startManagedRunner(
  { dk, env }: RunnerPorts,
  root: string,
  notify: string[],
): RunnerResult {
  const args = dkCommand.start(root, notify);
  try {
    const { pid, started, warnings: raw } = dkReport(args, dk(args, runnerEnv(env)));
    const warnings = normaliseProblems(raw);
    if (typeof pid !== "number" || typeof started !== "boolean" || warnings === null) {
      throw unexpectedReport(args);
    }
    return { pid, action: started ? "started" : "kept", warnings };
  } catch (error) {
    return { action: "blocked", reason: errorMessage(error) };
  }
}

// `runner stop` waits its default 15 minutes for every project to be idle and 150 seconds more for
// the lock to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner({ dk, env }: RunnerPorts, root: string): RunnerResult {
  const args = dkCommand.stop(root);
  try {
    const { pid, stopped } = dkReport(args, dk(args, runnerEnv(env)));
    if (stopped !== true || !(pid === null || typeof pid === "number")) {
      throw unexpectedReport(args);
    }
    return pid === null ? { action: "already-stopped" } : { pid, action: "stopped" };
  } catch (error) {
    return {
      action: "blocked",
      reason:
        `Delivery Kit did not verify an idle stop (${errorMessage(error)}). ` +
        "Check delivery-kit status before retrying",
    };
  }
}

const deliverySha = (value: unknown): string | null =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;

const ciStates: readonly unknown[] = [
  "failure",
  "running",
  "success",
  "superseded",
  "timeout",
  "unauthenticated",
];
const deploymentStates: readonly unknown[] = [
  "failure",
  "pending",
  "skipped",
  "success",
  "superseded",
];

/** What Delivery Kit's `status` says about a project. */
export interface ProjectDelivery {
  project: string;
  deliveryMode: "scheduled" | "one-off" | null;
  desiredState: "enabled" | "paused" | null;
  /** The next scheduled delivery, or null without one. */
  nextDelivery: string | null;
  /** The gate failed for the local HEAD, so nothing ships until it changes or is gated again. */
  gateFailed?: true;
  outcome?: NonNullable<ReturnType<typeof deliveryOutcome>>;
}

function deliveryOutcome(delivery: unknown) {
  const fields = isRecord(delivery) ? delivery : {};
  const pushSha = deliverySha(fields.pushSha);
  const lastDeployedSha = deliverySha(fields.lastDeployedSha);
  if (pushSha === null && lastDeployedSha === null) {
    return null;
  }
  return {
    pushSha,
    ci: pushSha !== null && ciStates.includes(fields.ci) ? fields.ci : null,
    deployment:
      pushSha !== null && deploymentStates.includes(fields.deployment) ? fields.deployment : null,
    lastDeployedSha,
  };
}

/** The runner. Only one that Delivery Kit described has more than `running` and `reason`. */
export interface DeliveryRunner {
  /** Whether it holds the lock of the workspace; null when that is unknown. */
  running: boolean | null;
  /** Why it is unknown. */
  reason?: string;
  /** The version of the running build, when Delivery Kit attests it. */
  version?: unknown;
  idle?: unknown;
  notify?: unknown;
  identityStatus?: unknown;
}

interface DeliveryObservation {
  runner: DeliveryRunner;
  projects: ProjectDelivery[];
  /** True when a fully validated exit-1 report supplied the projects. */
  partial?: boolean;
}

/**
 * The runner and each project's mode, control and last outcome in the STATUS that Delivery Kit
 * printed.
 */
function describeDelivery(status: Json): DeliveryObservation {
  const { projects, runner } = status;
  if (!isRecord(runner) || typeof runner.running !== "boolean") {
    throw new Error("Delivery Kit status did not describe the runner");
  }
  if (!Array.isArray(projects)) {
    throw new Error("Delivery Kit status did not describe the projects");
  }
  const { identityStatus, idle, notify, running, version } = runner;
  return {
    runner: { running, version, idle, notify, identityStatus },
    projects: (projects as unknown[]).map((entry): ProjectDelivery => {
      if (!isRecord(entry) || typeof entry.projectId !== "string") {
        throw new Error("Delivery Kit status did not describe a project");
      }
      const { control, delivery, deliveryMode, headSkipped, nextDelivery, projectId } =
        entry as Json;
      const desired = isRecord(control) && isRecord(control.desired) ? control.desired.state : null;
      const outcome = deliveryOutcome(delivery);
      return {
        project: projectId as string,
        deliveryMode:
          deliveryMode === "scheduled" || deliveryMode === "one-off" ? deliveryMode : null,
        desiredState: desired === "enabled" || desired === "paused" ? desired : null,
        nextDelivery: typeof nextDelivery === "string" ? nextDelivery : null,
        ...(headSkipped === "gate-failed" ? { gateFailed: true } : {}),
        ...(outcome ? { outcome } : {}),
      };
    }),
  };
}

const unavailable = (error: unknown): DeliveryObservation => ({
  runner: { running: null, reason: errorMessage(error) },
  projects: [],
});

/** Observe the workspace runner and each delivery project with one `status --workspace ROOT`. */
export function deliveryDiagnostics(ports: SystemPorts, root: string): DeliveryObservation {
  try {
    const dk = ports.dk ?? workspaceDk(root, 3000);
    const args = dkCommand.status(root);
    return describeDelivery(dkReport(args, dk(args, runnerEnv(ports.env ?? process.env))));
  } catch (error) {
    return unavailable(error);
  }
}

/** As deliveryDiagnostics, for a caller that reads more while Delivery Kit has MS to answer. */
export async function observeDelivery(
  ports: SystemPorts,
  root: string,
  ms: number,
): Promise<DeliveryObservation> {
  try {
    const args = dkCommand.status(root);
    const env = runnerEnv(ports.env ?? process.env);
    const result = await (ports.dk
      ? ports.dk(args, env)
      : runKitAsync(installedCli(root, deliveryCli), ["--format", "json", ...args], env, ms));
    const report = !result.error && result.status === 1 ? reportIn(result) : null;
    if (report === null) {
      return describeDelivery(dkReport(args, result));
    }
    // Only a fully validated report contributes projects; its runner state remains unknown.
    return {
      ...unavailable(dkFailure(args, result)),
      projects: describeDelivery(report).projects,
      partial: true,
    };
  } catch (error) {
    return unavailable(error);
  }
}
