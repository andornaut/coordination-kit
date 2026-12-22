import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

import { type InstalledCli, installedMessaging } from "./installed-kits.ts";
import { normaliseProblems, type Problem, problem } from "./problems.ts";
import { AddressNotInHandoff, HandoffClosed, Refusal, UnknownAddress } from "./refusal.ts";
import type {
  AppEntry,
  CkPort,
  Env,
  Handoff,
  Harness,
  Layout,
  MistralSessionProof,
  Ports,
  ProcessResult,
  Request,
  ResolvedRequest,
  RoleCheckReport,
  RoleCheckResult,
  RoleEntry,
  RoleList,
} from "./types.ts";

// Workspace Kit reads Coordination Kit state only through the installed CLI.
// Each normalise function below is the one place that knows a command's JSON shape.

const HARNESSES: readonly string[] = ["claude", "codex", "mistral"];
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const absolute = (value: unknown): value is string => text(value) && isAbsolute(value);
/** Coordination Kit's slug rule, which app IDs, role names and short names follow. */
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const slug = (value: unknown): value is string => typeof value === "string" && SLUG.test(value);
/** Coordination Kit's canonical conversation ID: a lowercase UUID. */
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const conversationIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((id) => typeof id === "string" && CONVERSATION_ID.test(id)) &&
  new Set(value).size === value.length;
export const isHarness = (value: unknown): value is Harness =>
  typeof value === "string" && HARNESSES.includes(value);

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Run an installed kit CLI with this Node.js. A missing or unsupported install fails the call. */
export function runKit(
  kit: InstalledCli,
  args: string[],
  env: Env | undefined,
  timeout: number,
): ProcessResult {
  if (kit.cli === undefined) {
    throw new Error(kit.reason);
  }
  return spawnSync(process.execPath, [kit.cli, ...args], {
    encoding: "utf8",
    env,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
}

/** The default CLI port: run the workspace's installed Coordination Kit. */
// `wake pause` waits up to 30 seconds for in-flight wakes before it answers.
export function installedCk(timeout = 60000): CkPort {
  return (root, args, env) =>
    runKit(installedMessaging(root), ["--root", root, ...args], env, timeout);
}

/** Workspace Kit acts for the workspace, never as the calling conversation. */
export function operatorEnv(env: Env): Env {
  const result = { ...env };
  delete result.CLAUDE_CODE_SESSION_ID;
  delete result.CODEX_THREAD_ID;
  delete result.VIBE_SESSION;
  delete result.WORKSPACE_KIT_MISTRAL_ROLE;
  return result;
}

function runCk(ports: Ports, root: string, args: string[]): ProcessResult {
  return (ports.ck ?? installedCk())(root, args, operatorEnv(ports.env ?? process.env));
}

/**
 * Why a child process failed: its stderr, else its spawn error, else FALLBACK, which defaults to
 * `exit STATUS`.
 */
export function processFailure(result: ProcessResult, fallback = `exit ${result.status}`): string {
  return result.stderr?.trim() || result.error?.message || fallback;
}

export function ckJson(
  ports: Ports,
  root: string,
  args: string[],
  preserveRefusal = false,
): unknown {
  const command = `coordination-kit ${args.slice(0, 2).join(" ")}`;
  const result = runCk(ports, root, args);
  if (preserveRefusal && result.status === 3 && !result.error) {
    // The refusal is the last line on stderr.
    let refusal: unknown;
    try {
      refusal = JSON.parse((result.stderr ?? "").trim().split("\n").at(-1) ?? "");
    } catch {
      refusal = null;
    }
    if (isObject(refusal) && text(refusal.error)) {
      const { error, ...details } = refusal;
      throw new Refusal(
        error,
        `${command} refused`,
        Object.fromEntries(
          Object.entries(details).filter((entry): entry is [string, string] => text(entry[1])),
        ),
      );
    }
  }
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${processFailure(result)}`);
  }
  try {
    return JSON.parse(result.stdout ?? "");
  } catch {
    throw new Error(`${command} printed invalid JSON`);
  }
}

/**
 * The instructions file of an app or role entry of `role list`: an absolute path, or `null` when
 * the file is missing or none applies. Throws on any other value, including a missing field.
 */
export function instructionsPath(entry: Record<string, unknown>): string | null {
  const value = entry.instructions;
  if (value === null || absolute(value)) {
    return value;
  }
  throw new Error("invalid instructions path");
}

/**
 * Normalise `role list` output (Coordination Kit 24):
 *
 *   {"schema": 1, "revision": N, "root": ABS, "stateDir": ABS, "codexControlSocket": ABS|null,
 *    "apps": [{"app", "name", "path": ABS, "branch", "short", "instructions": ABS|null}],
 *    "roles": [{"address", "app", "short", "role", "default", "harness",
 *      "conversations": {"claude", "codex", "mistral"}, "clearedFrom": [UUID...], "cwd": ABS,
 *      "instructions": ABS|null}]}
 *
 * `short` is the app's short name, a slug that is unique among the apps; a role reports its
 * app's. A role's `cwd` is its app's directory in the app's primary checkout, the app's `path`,
 * where its session runs; it is derived and may not exist. An app's `instructions` are its app
 * instructions, for every role of the app, and a role's `instructions` are the declared role's own
 * role instructions, null for the role of an app without declared roles; see instructionsPath.
 * A role's `clearedFrom` lists the distinct Claude conversations its binding was cleared from with
 * `/clear`, oldest first, and is empty for none. The optional `claudeLaunchCwd` is the root or the
 * role's `cwd`, and the root only for the role of a single-role app; see launchDirectory.
 * Workspace Kit ignores `name`, `path`, `branch` and `default`. Returns the fields with
 * `apps` keyed by app and `roles` keyed by address.
 */
export function normaliseRoleList(raw: unknown): RoleList {
  const invalid = (detail: string) =>
    new Error(`Unexpected coordination-kit role list output: ${detail}`);
  if (!isObject(raw) || raw.schema !== 1) {
    throw invalid("schema");
  }
  if (typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    throw invalid("revision");
  }
  const { codexControlSocket, revision, root, stateDir } = raw;
  if (!absolute(root)) {
    throw invalid("root");
  }
  if (!absolute(stateDir)) {
    throw invalid("stateDir");
  }
  if (codexControlSocket !== null && !absolute(codexControlSocket)) {
    throw invalid("codexControlSocket");
  }
  if (!Array.isArray(raw.apps)) {
    throw invalid("apps");
  }
  const apps: Record<string, AppEntry> = {};
  const shortNames = new Set<string>();
  for (const entry of raw.apps as unknown[]) {
    if (
      !isObject(entry) ||
      !text(entry.app) ||
      Object.hasOwn(apps, entry.app) ||
      !slug(entry.short) ||
      shortNames.has(entry.short)
    ) {
      throw invalid(`app ${isObject(entry) ? String(entry.app) : undefined}`);
    }
    let instructions: string | null;
    try {
      instructions = instructionsPath(entry);
    } catch (error) {
      throw invalid(`app ${entry.app}: ${errorMessage(error)}`);
    }
    shortNames.add(entry.short);
    apps[entry.app] = {
      app: entry.app,
      short: entry.short,
      instructions,
    };
  }
  if (!Array.isArray(raw.roles)) {
    throw invalid("roles");
  }
  const roles: Record<string, RoleEntry> = {};
  for (const entry of raw.roles as unknown[]) {
    if (!isObject(entry) || !text(entry.address)) {
      throw invalid("address");
    }
    const { address, conversations } = entry;
    if (Object.hasOwn(roles, address)) {
      throw invalid(`duplicate ${address}`);
    }
    if (
      !text(entry.app) ||
      !Object.hasOwn(apps, entry.app) ||
      entry.short !== apps[entry.app]?.short ||
      !(entry.role === null || text(entry.role)) ||
      !isHarness(entry.harness) ||
      !isObject(conversations) ||
      !HARNESSES.every(
        (harness) => conversations[harness] === null || text(conversations[harness]),
      ) ||
      (conversations.mistral !== null &&
        !(
          typeof conversations.mistral === "string" && CONVERSATION_ID.test(conversations.mistral)
        )) ||
      !conversationIds(entry.clearedFrom) ||
      (entry.codexResetFrom !== undefined &&
        (!conversationIds(entry.codexResetFrom) || entry.codexResetFrom.length > 16)) ||
      !absolute(entry.cwd) ||
      (entry.codexNativeCwd !== undefined &&
        entry.codexNativeCwd !== entry.cwd &&
        entry.codexNativeCwd !== root) ||
      (entry.claudeLaunchCwd !== undefined &&
        entry.claudeLaunchCwd !== entry.cwd &&
        entry.claudeLaunchCwd !== root)
    ) {
      throw invalid(address);
    }
    const native = entry.mistralSession;
    let mistralSession: MistralSessionProof | null = null;
    if (native !== null) {
      if (
        !isObject(native) ||
        typeof native.nativeId !== "string" ||
        !CONVERSATION_ID.test(native.nativeId) ||
        !absolute(native.cwd) ||
        typeof native.pid !== "number" ||
        !Number.isSafeInteger(native.pid) ||
        native.pid <= 0 ||
        typeof native.startTime !== "string" ||
        !/^\d+$/.test(native.startTime)
      ) {
        throw invalid(address);
      }
      mistralSession = {
        nativeId: native.nativeId,
        cwd: native.cwd,
        pid: native.pid,
        startTime: native.startTime,
      };
    }
    let roleInstructions: string | null;
    try {
      roleInstructions = instructionsPath(entry);
    } catch (error) {
      throw invalid(`${address}: ${errorMessage(error)}`);
    }
    roles[address] = {
      address,
      app: entry.app,
      short: entry.short as string,
      role: entry.role,
      harness: entry.harness,
      conversations: {
        claude: conversations.claude as string | null,
        codex: conversations.codex as string | null,
        mistral: conversations.mistral as string | null,
      },
      clearedFrom: [...entry.clearedFrom],
      mistralSession,
      ...(entry.codexResetFrom === undefined
        ? {}
        : { codexResetFrom: [...(entry.codexResetFrom as string[])] }),
      cwd: entry.cwd,
      ...(typeof entry.codexNativeCwd === "string" ? { codexNativeCwd: entry.codexNativeCwd } : {}),
      ...(typeof entry.claudeLaunchCwd === "string"
        ? { claudeLaunchCwd: entry.claudeLaunchCwd }
        : {}),
      roleInstructions,
    };
  }
  const counts = new Map<string, number>();
  for (const role of Object.values(roles)) {
    counts.set(role.app, (counts.get(role.app) ?? 0) + 1);
  }
  for (const role of Object.values(roles)) {
    if (
      role.codexNativeCwd !== undefined &&
      role.codexNativeCwd !== role.cwd &&
      counts.get(role.app) !== 1
    ) {
      throw invalid(`${role.address}: shared Codex directory requires a single-role app`);
    }
    if (launchDirectory(role) !== role.cwd && counts.get(role.app) !== 1) {
      throw invalid(`${role.address}: shared Claude directory requires a single-role app`);
    }
  }
  return { revision, root, stateDir, codexControlSocket, apps, roles };
}

/** Read the role list for this workspace. Callers fence on its revision by reading it again. */
export function readRoleList(ports: Ports, root: string): RoleList {
  const roleList = normaliseRoleList(ckJson(ports, root, ["role", "list"]));
  if (roleList.root !== root) {
    throw new Error(`coordination-kit role list reported root ${roleList.root} for ${root}`);
  }
  return roleList;
}

/** Only an exact fresh Claude or Mistral target join may advance the nested launch revision. */
export function exactFreshTargetBinding(
  before: RoleList,
  after: RoleList,
  role: string,
  harness: "claude" | "mistral",
  id: string,
): boolean {
  const previous = before.roles[role];
  const current = after.roles[role];
  if (
    !previous ||
    !current ||
    previous.harness === harness ||
    previous.conversations[harness] === id ||
    current.conversations[harness] !== id ||
    after.revision !== before.revision + 1
  ) {
    return false;
  }
  // Native proof is dynamic and independent of the registry revision.
  const comparable = (list: RoleList) => {
    const copy = structuredClone(list);
    for (const entry of Object.values(copy.roles)) {
      entry.mistralSession = null;
    }
    return copy;
  };
  const expected = comparable(before);
  expected.revision = after.revision;
  expected.roles[role]!.conversations[harness] = id;
  // Coordination Kit clears the previous Claude conversation's reset lineage on a new target.
  if (harness === "claude") {
    expected.roles[role]!.clearedFrom = [];
  }
  return JSON.stringify(expected) === JSON.stringify(comparable(after));
}

/**
 * Workspace paths, all taken from the role list. Each kit keeps its state in
 * `<root>/.<kit>/`, so Workspace Kit's is `<root>/.workspace-kit`.
 */
export function workspaceLayout(roleList: RoleList): Layout {
  return {
    root: roleList.root,
    stateDir: resolve(roleList.root, ".workspace-kit"),
  };
}

/** The registered entry of a role address; throws for an address the role list lacks. */
export function roleEntry(roleList: RoleList, role: string): RoleEntry {
  const entry = Object.hasOwn(roleList.roles, role) ? roleList.roles[role] : undefined;
  if (entry === undefined) {
    throw new Error(`Unknown ADDRESS ${role}`);
  }
  return entry;
}

/** The directory a role's Claude session launches in. A role list without one gives the checkout. */
export function launchDirectory(entry: RoleEntry): string {
  return entry.claudeLaunchCwd ?? entry.cwd;
}

/**
 * Resolve command-line addresses to sorted, unique role addresses. A role
 * address resolves to itself, and an app resolves to all of its roles.
 */
export function resolveAddresses(roleList: RoleList, addresses: string[]): string[] {
  const roles = new Set<string>();
  for (const address of addresses) {
    if (Object.hasOwn(roleList.roles, address)) {
      roles.add(address);
      continue;
    }
    const members = Object.values(roleList.roles).filter((entry) => entry.app === address);
    if (!members.length) {
      throw new UnknownAddress(address);
    }
    for (const entry of members) {
      roles.add(entry.address);
    }
  }
  return [...roles].sort();
}

/**
 * Normalise `handoff show ID` output (Coordination Kit 23):
 *
 *   {"schema": 1, "handoff": {"id", "state", "from", "to", "scope": [ADDRESS...],
 *    "roles": [{"role": ADDRESS, "from", "hold", "readyAt"}], "openedAt", "updatedAt"},
 *    "holds": [...]}
 *
 * `state` is preparing, sent, completed or cancelled. Returns the handoff's ID, state, target
 * harness and role addresses. Only start may opt into a completed Codex handoff, requiring its
 * accepted target conversations. Other closed states are refused.
 */
export function normaliseHandoff(raw: unknown, id: string, completed = false): Handoff {
  const handoff = isObject(raw) && raw.schema === 1 ? raw.handoff : undefined;
  if (
    !isObject(handoff) ||
    handoff.id !== id ||
    !text(handoff.state) ||
    !isHarness(handoff.to) ||
    !Array.isArray(handoff.roles) ||
    !(handoff.roles as unknown[]).every((entry) => isObject(entry) && text(entry.role))
  ) {
    throw new Error("Unexpected coordination-kit handoff show output");
  }
  if (completed && handoff.state === "completed" && handoff.to === "codex") {
    const targets = Object.fromEntries(
      (handoff.roles as { role: string; target?: unknown }[]).map(({ role, target }) => [
        role,
        target,
      ]),
    );
    if (
      Object.keys(targets).length === 0 ||
      Object.keys(targets).length !== handoff.roles.length ||
      !Object.values(targets).every(
        (target): target is string => typeof target === "string" && CONVERSATION_ID.test(target),
      )
    ) {
      throw new Refusal("handoff-target-unverified", `Handoff ${id} has no exact accepted target`, {
        handoff: id,
      });
    }
    return {
      id,
      state: "completed",
      to: "codex",
      roles: Object.keys(targets),
      targets: targets as Record<string, string>,
    };
  }
  if (handoff.state !== "preparing" && handoff.state !== "sent") {
    throw new HandoffClosed(id, handoff.state);
  }
  return {
    id,
    state: handoff.state,
    to: handoff.to,
    roles: (handoff.roles as { role: string }[]).map(({ role }) => role),
  };
}

/**
 * Read the handoff ID with `handoff show ID`. Coordination Kit's refusal, such as
 * handoff-missing, is Workspace Kit's refusal with the handoff ID.
 */
export function readHandoff(ports: Ports, root: string, id: string, completed = false): Handoff {
  const result = runCk(ports, root, ["handoff", "show", id]);
  if (result.status === 3 && !result.error) {
    // The refusal is the last line on stderr.
    let refusal: unknown;
    try {
      refusal = JSON.parse((result.stderr ?? "").trim().split("\n").at(-1) ?? "");
    } catch {
      refusal = null;
    }
    if (isObject(refusal) && text(refusal.error)) {
      throw new Refusal(refusal.error, `coordination-kit refused handoff ${id}`, { handoff: id });
    }
  }
  if (result.error || result.status !== 0) {
    throw new Error(`coordination-kit handoff show failed: ${processFailure(result)}`);
  }
  let output: unknown;
  try {
    output = JSON.parse(result.stdout ?? "");
  } catch {
    throw new Error("coordination-kit handoff show printed invalid JSON");
  }
  return normaliseHandoff(output, id, completed);
}

/**
 * The roles a command with --handoff selects: the handoff's roles, or ADDRESS, each of whose
 * roles must be in the handoff.
 */
export function handoffRoles(roleList: RoleList, handoff: Handoff, addresses: string[]): string[] {
  if (!addresses.length) {
    return resolveAddresses(roleList, handoff.roles);
  }
  for (const address of addresses) {
    const outside = resolveAddresses(roleList, [address]).some(
      (role) => !handoff.roles.includes(role),
    );
    if (outside) {
      throw new AddressNotInHandoff(address, handoff.id);
    }
  }
  return resolveAddresses(roleList, addresses);
}

/** REQUEST with its --handoff read from Coordination Kit, or no handoff. */
export function resolveRequest(ports: Ports, root: string, request: Request): ResolvedRequest {
  const { addresses, all, command, newConversation, send } = request;
  return {
    command,
    addresses,
    all,
    root: request.root,
    send,
    newConversation,
    handoff:
      request.handoff === undefined
        ? null
        : readHandoff(ports, root, request.handoff, command === "start" && !newConversation),
  };
}

/** The roles a request selects: its handoff's, its ADDRESS, or every registered role. */
export function selectedRoles(
  roleList: RoleList,
  request: Pick<ResolvedRequest, "addresses" | "handoff">,
): string[] {
  if (request.handoff) {
    return handoffRoles(roleList, request.handoff, request.addresses);
  }
  return request.addresses.length
    ? resolveAddresses(roleList, request.addresses)
    : Object.keys(roleList.roles).sort();
}

export interface Question {
  id: string;
  role: string;
  state: string;
}

/**
 * Normalise `question list` output. Coordination Kit 23 prints
 * `{"schema": 1, "questions": [{"id", "role", "state", ...}]}`.
 */
export function normaliseQuestionList(raw: unknown): Question[] {
  if (
    !isObject(raw) ||
    raw.schema !== 1 ||
    !Array.isArray(raw.questions) ||
    !(raw.questions as unknown[]).every(
      (question) =>
        isObject(question) && text(question.id) && text(question.role) && text(question.state),
    )
  ) {
    throw new Error("Unexpected coordination-kit question list output");
  }
  return (raw.questions as Question[]).map(({ id, role, state }) => ({ id, role, state }));
}

export function pendingQuestionRoles(ports: Ports, root: string): Set<string> {
  const questions = normaliseQuestionList(
    ckJson(ports, root, ["question", "list", "--state", "pending"]),
  );
  return new Set(
    questions.filter((question) => question.state === "pending").map((question) => question.role),
  );
}

/**
 * Normalise `wake pause` and `wake resume` output, `{"schema": 1, "paused": BOOLEAN}`.
 * `wake pause` waits for in-flight wakes.
 */
export function normaliseWakeState(raw: unknown): boolean {
  if (!isObject(raw) || raw.schema !== 1 || typeof raw.paused !== "boolean") {
    throw new Error("Unexpected coordination-kit wake output");
  }
  return raw.paused;
}

export interface CkWakeControl {
  paused: () => boolean;
  set: (paused: boolean) => void;
}

/** Wake control through the CLI: `status` reports the wake pause as `wakes.paused`. */
export function wakeControl(ports: Ports, root: string): CkWakeControl {
  return {
    paused: () => normaliseCoordinationStatus(ckJson(ports, root, ["status"])).paused,
    set: (paused) => {
      const args = ["wake", paused ? "pause" : "resume"];
      if (normaliseWakeState(ckJson(ports, root, args)) !== paused) {
        throw new Error(`coordination-kit ${args.join(" ")} was not confirmed`);
      }
    },
  };
}

/**
 * Normalise a Coordination Kit validation result, `{"schema": 1, "ok": BOOLEAN, "problems",
 * "warnings", ...}`, which exits 0 when ok and 1 otherwise. Returns it with its problems and
 * warnings normalised, or null when `ok` disagrees with the exit status or with its problems.
 */
function normaliseValidation(
  raw: unknown,
  passed: boolean,
): (Record<string, unknown> & { ok: boolean; problems: Problem[]; warnings: Problem[] }) | null {
  if (!isObject(raw) || raw.schema !== 1 || raw.ok !== passed) {
    return null;
  }
  const problems = normaliseProblems(raw.problems);
  const warnings = normaliseProblems(raw.warnings);
  if (problems === null || warnings === null || passed !== !problems.length) {
    return null;
  }
  return { ...raw, ok: passed, problems, warnings };
}

/**
 * Normalise `role check` output (Coordination Kit 23):
 *
 *   {"schema": 1, "ok": BOOLEAN, "revision": N,
 *    "roles": [{"address", "harness", "conversation", "bound", "exists", "socket"}],
 *    "problems": [{"code", "message", "subject": ADDRESS}], "warnings": []}
 *
 * `ok` must agree with the exit status and the problems. Returns the report.
 */
function normaliseRoleCheck(raw: unknown, passed: boolean): RoleCheckReport {
  const report = normaliseValidation(raw, passed);
  if (
    report === null ||
    typeof report.revision !== "number" ||
    !Array.isArray(report.roles) ||
    !(report.roles as unknown[]).every((role) => isObject(role) && text(role.address))
  ) {
    throw new Error("Unexpected coordination-kit role check output");
  }
  return report as RoleCheckReport;
}

/**
 * Run `role check [ADDRESS...]`, which checks each role without changing it: the
 * role is bound, its conversation exists on its harness and the Codex control
 * socket answers. It exits 0 when every check passes and 1 otherwise. Returns
 * {passed, report} with the printed JSON; other exits and unexpected output throw.
 */
export function roleCheck(ports: Ports, root: string, addresses: string[]): RoleCheckResult {
  const result = runCk(ports, root, ["role", "check", ...addresses]);
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw new Error(`coordination-kit role check failed: ${processFailure(result)}`);
  }
  let output: unknown;
  try {
    output = JSON.parse(result.stdout ?? "");
  } catch {
    throw new Error("coordination-kit role check printed invalid JSON");
  }
  const passed = result.status === 0;
  return { passed, report: normaliseRoleCheck(output, passed) };
}

/** A `coordination-kit check` report, or {error} when the call failed or printed anything else. */
export type CoordinationCheck =
  | (Record<string, unknown> & { ok: boolean; problems: Problem[]; warnings: Problem[] })
  | { error: string };

/**
 * Run `coordination-kit check`, which validates each app's work files and
 * documentation. It prints `{schema, ok, apps, problems, warnings}` and exits 0 when
 * ok, else 1 after the report. Returns the report, or {error} when the call fails or
 * prints anything else.
 */
export function coordinationCheck(ports: Ports, root: string): CoordinationCheck {
  let result: ProcessResult;
  try {
    result = runCk(ports, root, ["check"]);
  } catch (error) {
    return { error: errorMessage(error) };
  }
  if (!result.error && (result.status === 0 || result.status === 1)) {
    try {
      const report = normaliseValidation(JSON.parse(result.stdout ?? ""), result.status === 0);
      if (report) {
        return report;
      }
    } catch {
      // Unparseable output is reported as an error below.
    }
  }
  return {
    error: processFailure(
      result,
      `unexpected coordination-kit check output (exit ${result.status})`,
    ),
  };
}

export interface RoleCheckBlock {
  reason: string;
  roleCheck: unknown;
}

/**
 * Guard one role before a launch or send: null when `role check ADDRESS` passes,
 * otherwise {reason, roleCheck} with the printed JSON, or null JSON when the
 * check itself failed to run.
 */
export function roleCheckBlock(
  ports: Ports,
  root: string,
  role: string,
  mistralResume?: { revision: number; conversation: string },
): RoleCheckBlock | null {
  try {
    const { passed, report } = roleCheck(ports, root, [role]);
    if (passed) {
      return null;
    }
    // Vibe only proves a conversation while its native frontend is active. An exact bound
    // conversation with unknown existence may resume; the session planner still fences owners,
    // and startup must observe the live native hook before it reports a live frontend.
    const [entry] = report.roles;
    const [issue] = report.problems;
    if (
      mistralResume &&
      report.revision === mistralResume.revision &&
      report.roles.length === 1 &&
      entry?.address === role &&
      entry.harness === "mistral" &&
      entry.conversation === mistralResume.conversation &&
      entry.bound === true &&
      entry.exists === null &&
      report.problems.length === 1 &&
      issue?.code === "conversation-unknown" &&
      issue.subject === role
    ) {
      return null;
    }
    return { reason: "coordination-kit role check failed", roleCheck: report };
  } catch (error) {
    return { reason: errorMessage(error), roleCheck: null };
  }
}

/** The store sections and wake pause of `status` that Workspace Kit reads. */
export interface CoordinationStore {
  /** Coordination Kit's store status: `absent` means nothing is recorded. */
  status: "available" | "absent" | "unavailable";
  reason?: string;
  pendingQuestions: { id: string; role: string }[];
  activeHolds: { id: string; role: string | null; scope: string }[];
  unread: { id: string; to: string }[];
  staleChannels: { role: string; wake: string; at: string }[];
  /** Whether workspace wakes are paused; null when `status` printed no report. */
  paused: boolean | null;
}

const STORE_STATES: readonly unknown[] = ["available", "absent", "unavailable"];

/**
 * Normalise `status --format json` output (Coordination Kit 23, schema 3):
 *
 *   {"schema": 3, "root": ABS, "filters": {"address": ADDRESS|null},
 *    "store": {"status": "available"|"absent"|"unavailable", "reason"?},
 *    "pendingQuestions": [{"id", "role", "state": "pending", ...}],
 *    "activeHolds": [{"id", "role": ADDRESS|null, "scope", ...}],
 *    "unread": [{"id", "from", "to", "wake"}],
 *    "staleChannels": [{"role", "wake", "at"}],
 *    "complete": BOOLEAN, "wakes": {"paused": BOOLEAN}}
 *
 * A question's `role` is the role that opened it. A hold's `role` is its owner, and its `scope` is
 * `role` (the owner itself), `role:ADDRESS`, `app:APP` or a work scope. An unread original's `to`
 * is its recipient. A stale channel's `role` is a role whose latest wake Coordination Kit refused
 * because the role's Claude wake channel runs code that is no longer installed. `complete` is false
 * when the store is unavailable, and `wakes.paused` is the workspace wake pause.
 */
export function normaliseCoordinationStatus(raw: unknown): CoordinationStore & { paused: boolean } {
  const invalid = (detail: string) =>
    new Error(`Unexpected coordination-kit status output: ${detail}`);
  if (!isObject(raw) || raw.schema !== 3) {
    throw invalid("schema");
  }
  if (!absolute(raw.root)) {
    throw invalid("root");
  }
  if (!isObject(raw.filters) || !(raw.filters.address === null || text(raw.filters.address))) {
    throw invalid("filters");
  }
  const { store } = raw;
  if (
    !isObject(store) ||
    !STORE_STATES.includes(store.status) ||
    !(store.reason === undefined || text(store.reason))
  ) {
    throw invalid("store");
  }
  const list = (field: string, valid: (entry: Record<string, unknown>) => boolean) => {
    const entries = raw[field];
    if (!Array.isArray(entries) || !(entries as unknown[]).every((e) => isObject(e) && valid(e))) {
      throw invalid(field);
    }
    return entries as Record<string, unknown>[];
  };
  const pendingQuestions = list(
    "pendingQuestions",
    (question) => text(question.id) && text(question.role) && question.state === "pending",
  ).map(({ id, role }) => ({ id: id as string, role: role as string }));
  const activeHolds = list(
    "activeHolds",
    (hold) => text(hold.id) && (hold.role === null || text(hold.role)) && text(hold.scope),
  ).map(({ id, role, scope }) => ({
    id: id as string,
    role: role as string | null,
    scope: scope as string,
  }));
  const unread = list("unread", (message) => text(message.id) && text(message.to)).map(
    ({ id, to }) => ({ id: id as string, to: to as string }),
  );
  const staleChannels = list(
    "staleChannels",
    (channel) => text(channel.role) && text(channel.wake) && text(channel.at),
  ).map(({ at, role, wake }) => ({ role: role as string, wake: wake as string, at: at as string }));
  if (typeof raw.complete !== "boolean") {
    throw invalid("complete");
  }
  if (!isObject(raw.wakes) || typeof raw.wakes.paused !== "boolean") {
    throw invalid("wakes");
  }
  return {
    status: store.status as CoordinationStore["status"],
    ...(store.reason === undefined ? {} : { reason: store.reason }),
    pendingQuestions,
    activeHolds,
    unread,
    staleChannels,
    paused: raw.wakes.paused,
  };
}

/**
 * Whether an active hold holds a role, as Coordination Kit's wake guard decides: a role hold on it
 * (scope `role` owned by it, or `role:ADDRESS`) or an app hold on its app.
 */
export function holdsRole(
  hold: CoordinationStore["activeHolds"][number],
  entry: Pick<RoleEntry, "address" | "app">,
): boolean {
  return (
    (hold.scope === "role" && hold.role === entry.address) ||
    hold.scope === `role:${entry.address}` ||
    hold.scope === `app:${entry.app}`
  );
}

/** One role's Coordination Kit counts; each is null when unknown. */
export interface RoleCoordination {
  pendingQuestions: number | null;
  activeHolds: number | null;
  unread: number | null;
}

/** The coordination part of `status`: the store status and each selected role's counts. */
export interface CoordinationReport {
  status: CoordinationStore["status"];
  reason?: string;
  roles: Record<string, RoleCoordination>;
}

/** Count each role's pending questions, the active holds on it and its unread originals. */
export function countCoordination(
  roleList: RoleList,
  roles: string[],
  store: CoordinationStore,
): CoordinationReport {
  const known = store.status !== "unavailable";
  const count = (matches: number) => (known ? matches : null);
  return {
    status: store.status,
    ...(store.reason === undefined ? {} : { reason: store.reason }),
    roles: Object.fromEntries(
      roles.map((address) => {
        const entry = roleEntry(roleList, address);
        return [
          address,
          {
            pendingQuestions: count(
              store.pendingQuestions.filter((question) => question.role === address).length,
            ),
            activeHolds: count(store.activeHolds.filter((hold) => holdsRole(hold, entry)).length),
            unread: count(store.unread.filter((message) => message.to === address).length),
          },
        ];
      }),
    ),
  };
}

/**
 * Read the workspace's store and wake pause with one `status --format json`, which reads only the
 * store and the configuration and runs no Git command. Coordination Kit exits 0 whenever it prints
 * its report, partial or not. A failed call, unexpected output or an unavailable store is
 * `unavailable` with its reason, such as the store's refusal code, and no entries; only a printed
 * report gives the wake pause.
 */
export function readCoordinationStore(ports: Ports, root: string): CoordinationStore {
  const unknown = (reason: string, paused: boolean | null = null): CoordinationStore => ({
    status: "unavailable",
    reason,
    pendingQuestions: [],
    activeHolds: [],
    unread: [],
    staleChannels: [],
    paused,
  });
  let result: ProcessResult;
  try {
    result = runCk(ports, root, ["status", "--format", "json"]);
  } catch (error) {
    return unknown(errorMessage(error));
  }
  if (result.error || result.status !== 0) {
    return unknown(processFailure(result));
  }
  let output: unknown;
  try {
    output = JSON.parse(result.stdout ?? "");
  } catch {
    return unknown("printed invalid JSON");
  }
  let store: CoordinationStore;
  try {
    store = normaliseCoordinationStatus(output);
  } catch (error) {
    return unknown(errorMessage(error));
  }
  return store.status === "unavailable"
    ? unknown(`store unavailable: ${store.reason ?? "no reason given"}`, store.paused)
    : store;
}

/**
 * A problem for each selected role that Coordination Kit lists under `staleChannels`: its Claude
 * wake channel runs code that is no longer installed, so its wakes are refused until the channel
 * reconnects or the session restarts.
 */
export function staleChannelProblems(store: CoordinationStore, roles: string[]): Problem[] {
  const stale = new Set(store.staleChannels.map((channel) => channel.role));
  return roles
    .filter((role) => stale.has(role))
    .map((role) =>
      problem(
        "wake-channel-stale",
        `${role}: wake channel runs a Coordination Kit that is no longer installed; ` +
          "reconnect /mcp or restart the session",
        role,
      ),
    );
}
