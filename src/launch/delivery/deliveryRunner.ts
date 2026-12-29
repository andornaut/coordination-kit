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

/**
 * A `delivery-kit check` report with every problem and warning: the root's, then each project's
 * with the project ID as its subject. Or {error} when the call failed or printed anything else.
 */
type DeliveryCheck = { report: Json; problems: Problem[]; warnings: Problem[] } | { error: string };

/**
 * Normalise a `check` report, `{"schema": 1, "projects": [{"projectId", "problems", "warnings", ...}],
 * "ok": BOOLEAN, "problems", "warnings"}`, whose `ok` must agree with the exit status and with
 * the problems of the root and its projects. Returns null for any other output.
 */
function normaliseDeliveryCheck(raw: unknown, passed: boolean): DeliveryCheck | null {
  if (!isRecord(raw) || raw.schema !== 1 || raw.ok !== passed || !Array.isArray(raw.projects)) {
    return null;
  }
  const problems = normaliseProblems(raw.problems);
  const warnings = normaliseProblems(raw.warnings);
  if (problems === null || warnings === null) {
    return null;
  }
  for (const project of raw.projects as unknown[]) {
    const projectProblems = isRecord(project) ? normaliseProblems(project.problems) : null;
    const projectWarnings = isRecord(project) ? normaliseProblems(project.warnings) : null;
    if (
      !isRecord(project) ||
      typeof project.projectId !== "string" ||
      projectProblems === null ||
      projectWarnings === null
    ) {
      return null;
    }
    const subject = project.projectId;
    problems.push(
      ...projectProblems.map((entry) => ({ ...entry, subject: entry.subject ?? subject })),
    );
    warnings.push(
      ...projectWarnings.map((entry) => ({ ...entry, subject: entry.subject ?? subject })),
    );
  }
  return passed === !problems.length ? { report: raw, problems, warnings } : null;
}

/**
 * Run `delivery-kit check --workspace ROOT` once. Returns its report with its problems and warnings,
 * or {error} when the call fails, exits other than 0 or 1, or prints no report whose `ok`
 * matches the exit. Delivery Kit also exits 1 on a runtime error, with no report on stdout.
 */
export function deliveryCheck(ports: Pick<SystemPorts, "dk" | "env">, root: string): DeliveryCheck {
  const dk = ports.dk ?? workspaceDk(root, 30000);
  const env = runnerEnv(ports.env ?? process.env);
  let result: ProcessResult;
  try {
    result = dk(dkCommand.check(root), env);
  } catch (error) {
    return { error: errorMessage(error) };
  }
  if (!result.error && (result.status === 0 || result.status === 1)) {
    try {
      const check = normaliseDeliveryCheck(JSON.parse(result.stdout ?? ""), result.status === 0);
      if (check) {
        return check;
      }
    } catch {
      // Unparseable output is reported as an error below.
    }
  }
  return {
    error: processFailure(result, `unexpected delivery-kit check output (exit ${result.status})`),
  };
}

function isRunnerPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

/** The root runner fields that are read from Delivery Kit status. */
interface RunnerStatus {
  /** Derived from the root runner's `status`, "running" or "not running". */
  running: boolean;
  runnerLockHeld: boolean;
  identityStatus?: unknown;
  identity?: { pid?: unknown } | null;
  idle?: unknown;
  notify?: unknown;
  provenance?: { residentStatus?: unknown; resident?: { version?: unknown } } | null;
}

/** The root runner of the STATUS that `delivery-kit status` reports. */
function rootRunner(status: unknown): RunnerStatus {
  const runner = isRecord(status) ? status.runner : undefined;
  if (
    !isRecord(runner) ||
    (runner.status !== "running" && runner.status !== "not running") ||
    typeof runner.runnerLockHeld !== "boolean"
  ) {
    throw new Error("Delivery Kit status did not describe the runner");
  }
  return { ...runner, running: runner.status === "running" } as unknown as RunnerStatus;
}

function startReceiptPid(receipt: unknown): number | null {
  return isRecord(receipt) &&
    receipt.schema === 1 &&
    receipt.started === true &&
    receipt.method === "spawn" &&
    isRunnerPid(receipt.pid)
    ? receipt.pid
    : null;
}

// Delivery Kit's refusal exit. `runner start` refuses with runner-active when a root runner
// holds the root's lock.
const refusedExit = 3;

/**
 * Run `delivery-kit runner start` and return the PID of its exact startup receipt. Throws when
 * Delivery Kit refuses, fails or prints no receipt.
 */
function startRunner(ports: { dk: DkPort }, root: string, notify: string[], env: Env): number {
  const args = dkCommand.start(root, notify);
  const result = ports.dk(args, env);
  if (!result.error && result.status === refusedExit) {
    const refused = kitRefusal(result);
    const detail = refused?.reason ?? processFailure(result);
    throw new Error(
      refused?.error === "runner-active"
        ? `Delivery Kit refused to start: a root runner holds the root's lock (${detail})`
        : `Delivery Kit refused to start: ${processFailure(result)}`,
    );
  }
  const pid = startReceiptPid(parseDkResult(args, result));
  if (pid === null) {
    throw new Error("Delivery Kit did not return an exact startup receipt");
  }
  return pid;
}

export interface RunnerResult {
  action: string;
  pid?: number;
  reason?: string;
}

function stopReceiptResult(receipt: unknown): RunnerResult | null {
  if (!isRecord(receipt) || receipt.schema !== 1 || receipt.stopped !== true) {
    return null;
  }
  if (receipt.method === "none" && receipt.pid === null) {
    return { action: "already-stopped" };
  }
  if (receipt.method === "signal" && isRunnerPid(receipt.pid)) {
    return { pid: receipt.pid, action: "stopped" };
  }
  return null;
}

function currentRunnerPid(status: RunnerStatus): number | null {
  const pid = status.identity?.pid;
  return status.identityStatus === "current" && status.runnerLockHeld && isRunnerPid(pid)
    ? pid
    : null;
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
 * none is installed there or it does not know the command. Its refusal is thrown with its own code.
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
  if (result.status === 2) {
    return null;
  }
  const refused = result.status === refusedExit ? kitRefusal(result) : null;
  if (refused !== null) {
    throw new Refusal(refused.error, refused.reason ?? "Delivery Kit gave no reason");
  }
  const report = parseDkResult(args, result);
  const warnings = isRecord(report) ? normaliseProblems(report.warnings) : null;
  if (!isRecord(report) || typeof report.moved !== "boolean" || warnings === null) {
    throw new Error("delivery-kit workspace move printed an unexpected report");
  }
  return { moved: report.moved, warnings };
}

/** The problems of the runner and the projects in the report that a failed RESULT printed. */
function reportedProblems({ stdout }: ProcessResult): string | undefined {
  let report: unknown;
  try {
    report = JSON.parse(stdout ?? "");
  } catch {
    return undefined;
  }
  if (!isRecord(report)) {
    return undefined;
  }
  const sources = [report.runner, ...(Array.isArray(report.projects) ? report.projects : [])];
  const messages = sources.flatMap((source) =>
    (isRecord(source) ? (normaliseProblems(source.problems) ?? []) : []).map(
      ({ message }) => message,
    ),
  );
  return messages.length === 0 ? undefined : [...new Set(messages)].join("; ");
}

function dkFailure(args: string[], result: ProcessResult): Error {
  const reason = processFailure(result, reportedProblems(result));
  return new Error(`delivery-kit ${commandName(args)} failed: ${reason}`);
}

function parseDkJson(args: string[], result: ProcessResult): unknown {
  try {
    return JSON.parse(result.stdout ?? "");
  } catch {
    throw new Error(`delivery-kit ${commandName(args)} printed invalid JSON`);
  }
}

function parseDkResult(args: string[], result: ProcessResult): unknown {
  if (result.error || result.status !== 0) {
    throw dkFailure(args, result);
  }
  return parseDkJson(args, result);
}

/** A read-only report, marked partial only for an exit 1 that printed a report. */
function statusReport(args: string[], result: ProcessResult) {
  const partial = !result.error && result.status === 1 && Boolean(result.stdout?.trim());
  if (!partial && (result.error || result.status !== 0)) {
    throw dkFailure(args, result);
  }
  return { partial, report: parseDkJson(args, result) };
}

function dkStatus(ports: { dk: DkPort }, root: string, env: Env): unknown {
  const args = dkCommand.status(root);
  return parseDkResult(args, ports.dk(args, env));
}

function runnerStatus(ports: { dk: DkPort }, root: string, env: Env): RunnerStatus {
  return rootRunner(dkStatus(ports, root, env));
}

export interface RunnerPorts {
  dk: DkPort;
  env: Env;
}

function verifyStarted(status: RunnerStatus, expectedPid: number | undefined): string[] {
  const problems = [];
  if (!status.running) {
    problems.push("runner is not running");
  }
  if (!status.runnerLockHeld) {
    problems.push("runner lock is not held");
  }
  if (status.identityStatus !== "current") {
    problems.push("runner identity is not current");
  }
  if (status.identity?.pid !== expectedPid) {
    problems.push("runner PID differs from the startup receipt");
  }
  return problems;
}

/** Keep a verified running runner, or start the workspace's runner and verify it. */
export function startManagedRunner(
  ports: RunnerPorts,
  root: string,
  notify: string[],
): RunnerResult {
  const env = runnerEnv(ports.env);
  try {
    const status = runnerStatus(ports, root, env);
    if (status.runnerLockHeld) {
      const pid = currentRunnerPid(status);
      if (pid === null) {
        throw new Error("Delivery Kit reports an incomplete runner identity or lock state");
      }
      return { pid, action: "kept" };
    }
    if (status.running !== false) {
      throw new Error("Delivery Kit status does not confirm that the runner lock is free");
    }

    const pid = startRunner(ports, root, notify, env);

    const problems = verifyStarted(runnerStatus(ports, root, env), pid);
    if (problems.length) {
      throw new Error(`Started runner failed verification: ${problems.join("; ")}`);
    }
    return { pid, action: "started" };
  } catch (error) {
    return { action: "blocked", reason: errorMessage(error) };
  }
}

/** Whether the root runner runs as the process PID and holds its lock. */
export function runnerVerified(ports: RunnerPorts, root: string, pid: number | undefined): boolean {
  return !verifyStarted(runnerStatus(ports, root, runnerEnv(ports.env)), pid).length;
}

// `runner stop` waits its default 15 minutes for every project to be idle and 150 seconds more for
// the lock to clear.
export const stopCommandTimeout = 1_080_000;

/**
 * Why `runner stop` printed a receipt and exited 1: each problem it reports, such as an invalid
 * deployment receipt, or null when its stdout holds no such receipt.
 */
function stopProblems(result: ProcessResult): string | null {
  if (result.error || result.status !== 1) {
    return null;
  }
  try {
    const receipt: unknown = JSON.parse(result.stdout ?? "");
    const problems = isRecord(receipt) ? normaliseProblems(receipt.problems) : null;
    return problems?.length
      ? problems
          .map(({ message, subject }) => (subject ? `${subject}: ${message}` : message))
          .join("; ")
      : null;
  } catch {
    return null;
  }
}

export function stopManagedRunner(ports: RunnerPorts, root: string): RunnerResult {
  const env = runnerEnv(ports.env);
  const args = dkCommand.stop(root);
  let cause = "it returned no receipt of a stopped runner";
  try {
    const run = ports.dk(args, env);
    const problems = stopProblems(run);
    if (problems !== null) {
      cause = problems;
    } else {
      const result = stopReceiptResult(parseDkResult(args, run));
      if (result) {
        return result;
      }
    }
  } catch (error) {
    cause = errorMessage(error);
  }
  return {
    action: "blocked",
    reason:
      `Delivery Kit did not verify an idle stop (${cause}). ` +
      "Check delivery-kit status before retrying",
  };
}

const deliverySha = (value: unknown): string | null =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;

const ciStates: readonly unknown[] = [
  "failure",
  "pending",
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

const identityStatuses: readonly unknown[] = [
  "current",
  "stale",
  "unattested",
  "unreadable",
  "absent",
];

function observeRunner(runner: RunnerStatus) {
  const attested =
    runner.running &&
    runner.runnerLockHeld &&
    runner.identityStatus === "current" &&
    runner.provenance?.residentStatus === "attested";
  const runnerVersion = runner.provenance?.resident?.version;
  return {
    status: runner.running ? ("running" as const) : ("not running" as const),
    runnerLockHeld: runner.runnerLockHeld,
    idle: typeof runner.idle === "boolean" ? runner.idle : null,
    notify:
      Array.isArray(runner.notify) && runner.notify.every((address) => typeof address === "string")
        ? (runner.notify as string[])
        : null,
    identityStatus: identityStatuses.includes(runner.identityStatus)
      ? runner.identityStatus
      : "unknown",
    deliveryKitVersion: attested && typeof runnerVersion === "string" ? runnerVersion : null,
  };
}

/** The root runner. Only one that Delivery Kit described has the fields of observeRunner. */
export interface DeliveryRunner extends Partial<Omit<ReturnType<typeof observeRunner>, "status">> {
  status: "running" | "not running" | "not configured" | "unavailable";
  /** Why it is unavailable. */
  reason?: string;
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
function describeDelivery(status: unknown): DeliveryObservation {
  const runner = observeRunner(rootRunner(status));
  if (!isRecord(status) || !Array.isArray(status.projects)) {
    throw new Error("Delivery Kit status did not describe the projects");
  }
  return {
    runner,
    projects: status.projects.map((entry): ProjectDelivery => {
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
  runner: { status: "unavailable", reason: errorMessage(error) },
  projects: [],
});

/** Observe the workspace runner and each delivery project with one `status --workspace ROOT`. */
export function deliveryDiagnostics(ports: SystemPorts, root: string): DeliveryObservation {
  try {
    const dk = ports.dk ?? workspaceDk(root, 3000);
    return describeDelivery(dkStatus({ dk }, root, runnerEnv(ports.env ?? process.env)));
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
    const { partial, report } = statusReport(args, result);
    const delivery = describeDelivery(report);
    if (!partial) {
      return delivery;
    }
    // Only a fully validated report contributes projects; its runner state remains unknown.
    return { ...unavailable(dkFailure(args, result)), projects: delivery.projects, partial: true };
  } catch (error) {
    return unavailable(error);
  }
}
