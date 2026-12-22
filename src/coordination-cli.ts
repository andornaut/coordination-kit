import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

import { type InstalledCli, installedMessaging } from "./installed-kits.ts";
import { normaliseProblems, type Problem, problem, restartCommand } from "./problems.ts";
import { Refusal } from "./refusal.ts";
import type {
  AppEntry,
  CkPort,
  CrewCheckEntry,
  CrewCheckReport,
  CrewEntry,
  CrewList,
  Env,
  FrontendProof,
  Harness,
  Layout,
  Ports,
  ProcessResult,
  Request,
  SessionEntry,
  Work,
} from "./types.ts";

// Workspace Kit reads Coordination Kit state only through the installed CLI.
// Each normalise function below is the one place that knows a command's JSON shape.

const HARNESSES: readonly string[] = ["claude", "codex", "mistral", "pi", "pi-roam"];
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const absolute = (value: unknown): value is string => text(value) && isAbsolute(value);
/** Coordination Kit's slug rule, which app IDs and session names follow. */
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
const installedCk: CkPort = (root, args, env) =>
  runKit(installedMessaging(root), ["--root", root, ...args], env, 60000);

/** The control socket of the Codex app server, or throw without one. */
export function codexSocket({ codexControlSocket }: Pick<CrewList, "codexControlSocket">): string {
  if (codexControlSocket === null) {
    throw new Error("crew list reports no Codex control socket");
  }
  return codexControlSocket;
}

/** The variables that say which conversation runs a command. */
export const IDENTITY_VARIABLES = [
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "VIBE_SESSION",
  "WORKSPACE_KIT_MISTRAL_CREW",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_ROAM_SESSION_ID",
];

/** Workspace Kit acts for the workspace, never as the calling conversation. */
export const operatorEnv = (env: Env): Env =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !IDENTITY_VARIABLES.includes(name)));

function runCk(ports: Ports, root: string, args: string[]): ProcessResult {
  return (ports.ck ?? installedCk)(root, args, operatorEnv(ports.env ?? process.env));
}

/**
 * Why a child process failed: its stderr, else its spawn error, else FALLBACK, which defaults to
 * `exit STATUS`.
 */
export function processFailure(result: ProcessResult, fallback = `exit ${result.status}`): string {
  return result.stderr?.trim() || result.error?.message || fallback;
}

/** The JSON of a Coordination Kit command, which must exit with one of ACCEPTED. */
function ckOutput(ports: Ports, root: string, args: string[], accepted: number[]) {
  const command = `coordination-kit ${args.slice(0, 2).join(" ")}`;
  const result = runCk(ports, root, args);
  if (result.error || !accepted.includes(result.status ?? -1)) {
    throw new Error(`${command} failed: ${processFailure(result)}`);
  }
  try {
    return { output: JSON.parse(result.stdout ?? "") as unknown, status: result.status };
  } catch {
    throw new Error(`${command} printed invalid JSON`);
  }
}

export const ckJson = (ports: Ports, root: string, args: string[]): unknown =>
  ckOutput(ports, root, args, [0]).output;

const isConversation = (value: unknown): value is string =>
  typeof value === "string" && CONVERSATION_ID.test(value);

/** The proof of a session's frontend, null without any and undefined when it is malformed. */
function frontendProof(value: unknown): FrontendProof | null | undefined {
  if (value === null) {
    return null;
  }
  if (
    !isObject(value) ||
    !isConversation(value.conversation) ||
    !absolute(value.cwd) ||
    !Number.isSafeInteger(value.pid) ||
    Number(value.pid) <= 0 ||
    typeof value.startTime !== "string" ||
    !/^\d+$/.test(value.startTime)
  ) {
    return undefined;
  }
  const { conversation, cwd, startTime } = value;
  return { conversation, cwd, pid: Number(value.pid), startTime };
}

/**
 * Normalise `crew list` output:
 *
 *   {"schema": 1, "revision": N, "root": ABS, "stateDir": ABS, "codexControlSocket": ABS|null,
 *    "apps": [{"app", "name", "path": ABS, "branch", "short", "instructions": ABS|null}],
 *    "crews": [{"address", "app", "short", "crew", "default", "base", "cwd": ABS,
 *      "codexNativeCwd": ABS, "claudeLaunchCwd": ABS, "instructions": ABS|null,
 *      "sessions": [{"name", "harness", "conversation": UUID, "lead", "joinedAt",
 *        "clearedFrom": [UUID...], "codexResetFrom": [UUID...],
 *        "frontend": {"conversation": UUID, "cwd": ABS, "pid", "startTime"}|null}]}]}
 *
 * A crew's `cwd` is its app's directory in the app's primary checkout, where its sessions work; it is
 * derived and may not exist. `codexNativeCwd` and `claudeLaunchCwd` are the root or `cwd`, and the
 * root only for the crew of a single-crew app. `clearedFrom` and `codexResetFrom` list the earlier
 * conversations of a session, oldest first. Session names and conversations are unique in the root.
 * Returns `apps` keyed by app, `crews` by address and `sessions` by name, each with its crew's
 * directories.
 */
export function normaliseCrewList(raw: unknown): CrewList {
  const invalid = (detail: string) =>
    new Error(`Unexpected coordination-kit crew list output: ${detail}`);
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
  /** The instructions file of an app or crew, null when it is missing or none applies. */
  const instructionsOf = ({ instructions }: Record<string, unknown>, name: string) => {
    if (instructions === null || absolute(instructions)) {
      return instructions;
    }
    throw invalid(`${name}: invalid instructions path`);
  };
  if (!Array.isArray(raw.apps)) {
    throw invalid("apps");
  }
  const apps: Record<string, AppEntry> = {};
  for (const entry of raw.apps as unknown[]) {
    if (!isObject(entry) || !slug(entry.app) || Object.hasOwn(apps, entry.app)) {
      throw invalid(`app ${isObject(entry) ? String(entry.app) : undefined}`);
    }
    const { app } = entry;
    apps[app] = { instructions: instructionsOf(entry, `app ${app}`) };
  }
  if (!Array.isArray(raw.crews)) {
    throw invalid("crews");
  }
  const crews: Record<string, CrewEntry> = {};
  const sessions: Record<string, SessionEntry> = {};
  const conversations = new Set<string>();
  for (const entry of raw.crews as unknown[]) {
    if (!isObject(entry) || !text(entry.address)) {
      throw invalid("address");
    }
    const { address, app, base, cwd } = entry;
    const claudeLaunchCwd = entry.claudeLaunchCwd as string;
    const codexNativeCwd = entry.codexNativeCwd as string;
    if (
      Object.hasOwn(crews, address) ||
      !text(app) ||
      !Object.hasOwn(apps, app) ||
      !slug(base) ||
      !absolute(cwd) ||
      ![cwd, root].includes(codexNativeCwd) ||
      ![cwd, root].includes(claudeLaunchCwd) ||
      !Array.isArray(entry.sessions)
    ) {
      throw invalid(address);
    }
    const directories = { cwd, codexNativeCwd, claudeLaunchCwd };
    const crew: CrewEntry = {
      address,
      app,
      base,
      ...directories,
      instructions: instructionsOf(entry, address),
      sessions: [],
    };
    crews[address] = crew;
    for (const [index, member] of (entry.sessions as unknown[]).entries()) {
      const frontend = isObject(member) ? frontendProof(member.frontend) : undefined;
      if (
        !isObject(member) ||
        !slug(member.name) ||
        Object.hasOwn(sessions, member.name) ||
        !isHarness(member.harness) ||
        !isConversation(member.conversation) ||
        conversations.has(member.conversation) ||
        member.lead !== (index === 0) ||
        !conversationIds(member.clearedFrom) ||
        !conversationIds(member.codexResetFrom) ||
        frontend === undefined
      ) {
        throw invalid(`${address}: session ${isObject(member) ? String(member.name) : index}`);
      }
      const { clearedFrom, codexResetFrom, conversation, harness, name } = member;
      conversations.add(conversation);
      crew.sessions.push(name);
      sessions[name] = {
        name,
        crew: address,
        app,
        harness,
        conversation,
        lead: index === 0,
        clearedFrom: [...clearedFrom],
        codexResetFrom: [...codexResetFrom],
        frontend,
        ...directories,
      };
    }
  }
  for (const { address, app, claudeLaunchCwd, codexNativeCwd, cwd } of Object.values(crews)) {
    if (
      (codexNativeCwd !== cwd || claudeLaunchCwd !== cwd) &&
      Object.values(crews).filter((crew) => crew.app === app).length !== 1
    ) {
      throw invalid(`${address}: only the crew of a single-crew app uses the root`);
    }
  }
  return { revision, root, stateDir, codexControlSocket, apps, crews, sessions };
}

/** The absolute path of the extension or plugin that identifies and wakes the sessions of HARNESS. */
export function harnessExtension(ports: Ports, root: string, harness: "pi" | "pi-roam"): string {
  if (ports.harnessExtension) {
    return ports.harnessExtension(root, harness);
  }
  const result = runCk(ports, root, ["harness", "extension", harness]);
  const path = result.stdout?.trim();
  if (result.status !== 0 || !absolute(path) || path.includes("\n")) {
    throw new Error(
      `coordination-kit harness extension ${harness} failed: ${processFailure(result)}`,
    );
  }
  return path;
}

/** Read the crew list for this workspace. */
export function readCrewList(ports: Ports, root: string): CrewList {
  const crewList = normaliseCrewList(ckJson(ports, root, ["crew", "list"]));
  if (crewList.root !== root) {
    throw new Error(`coordination-kit crew list reported root ${crewList.root} for ${root}`);
  }
  return crewList;
}

/**
 * Whether the session NAME is recorded alike in BEFORE and AFTER, so that what a command planned for
 * it still holds. Other sessions can join, leave or clear meanwhile.
 */
export function sameSession(before: CrewList, after: CrewList, name: string): boolean {
  const facts = ({ codexControlSocket, sessions }: CrewList) => {
    const entry = Object.hasOwn(sessions, name) ? sessions[name] : undefined;
    // The lead changes when another session leaves, and the proof when a frontend starts.
    return entry && JSON.stringify([codexControlSocket, { ...entry, lead: 0, frontend: 0 }]);
  };
  const planned = facts(before);
  return planned !== undefined && planned === facts(after);
}

/**
 * Workspace paths, all taken from the crew list. Each kit keeps its state in
 * `<root>/.<kit>/`, so Workspace Kit's is `<root>/.workspace-kit`.
 */
export function workspaceLayout(crewList: Pick<CrewList, "root">): Layout {
  return {
    root: crewList.root,
    stateDir: resolve(crewList.root, ".workspace-kit"),
  };
}

/** The entry of the session NAME, or a refusal. */
export function sessionEntry(crewList: CrewList, name: string): SessionEntry {
  if (!Object.hasOwn(crewList.sessions, name)) {
    throw new Refusal("unknown-session", `Unknown session ${name}`, { session: name });
  }
  return crewList.sessions[name]!;
}

/** The entry of the crew ADDRESS, or a refusal. */
export function crewEntry(crewList: CrewList, address: string): CrewEntry {
  if (!Object.hasOwn(crewList.crews, address)) {
    throw new Refusal("unknown-crew", `Unknown crew ${address}`, { crew: address });
  }
  return crewList.crews[address]!;
}

type Selection = Pick<Request, "crew" | "harness" | "names">;

/** The sorted names a request selects: its NAMEs, else all that its crew and harness match. */
export function selectedSessions(
  crewList: CrewList,
  { crew, harness, names }: Selection,
): string[] {
  if (names.length) {
    return [...new Set(names.map((name) => sessionEntry(crewList, name).name))].sort();
  }
  const members =
    crew === undefined ? Object.keys(crewList.sessions) : crewEntry(crewList, crew).sessions;
  return members
    .filter((name) => harness === undefined || crewList.sessions[name]?.harness === harness)
    .sort();
}

/** The crews of the selected sessions, and without a NAME or a harness also those without any. */
export function selectedCrews(crewList: CrewList, selection: Selection): CrewEntry[] {
  const { crew, harness, names } = selection;
  if (names.length || harness !== undefined) {
    const found = selectedSessions(crewList, selection).map(
      (name) => sessionEntry(crewList, name).crew,
    );
    return [...new Set(found)].map((address) => crewEntry(crewList, address));
  }
  return crew === undefined ? Object.values(crewList.crews) : [crewEntry(crewList, crew)];
}

export interface Question {
  id: string;
  crew: string;
  /** The session that asked, null when it has left. */
  session: string | null;
  state: string;
}

const isQuestion = (value: unknown): value is Question =>
  isObject(value) &&
  text(value.id) &&
  text(value.crew) &&
  (value.session === null || text(value.session)) &&
  text(value.state);

/** Normalise `question list` output: `{"schema": 1, "questions": [Question...]}`. */
export function normaliseQuestionList(raw: unknown): Question[] {
  if (
    !isObject(raw) ||
    raw.schema !== 1 ||
    !Array.isArray(raw.questions) ||
    !raw.questions.every(isQuestion)
  ) {
    throw new Error("Unexpected coordination-kit question list output");
  }
  return raw.questions.map(({ crew, id, session, state }) => ({ id, crew, session, state }));
}

/** The names of the sessions with a pending question. */
export function pendingQuestionSessions(ports: Ports, root: string): Set<string> {
  const questions = normaliseQuestionList(
    ckJson(ports, root, ["question", "list", "--state", "pending"]),
  );
  return new Set(
    questions.flatMap(({ session, state }) =>
      state === "pending" && session !== null ? [session] : [],
    ),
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

const isWork = (value: Record<string, unknown>): value is Record<string, unknown> & Work =>
  Array.isArray(value.items) &&
  value.items.every(text) &&
  Array.isArray(value.lost) &&
  (value.lost as unknown[]).every(
    (lost) => isObject(lost) && text(lost.item) && text(lost.session),
  );

const known = (value: unknown): value is boolean | null =>
  value === null || typeof value === "boolean";

/**
 * Normalise `crew check` output:
 *
 *   {"schema": 1, "ok": BOOLEAN, "revision": N, "problems", "warnings",
 *    "sessions": [{"name", "crew", "harness", "conversation", "exists", "running", "socket",
 *      "items": ["APP:WORK_ID"], "lost": [{"item", "session"}]}]}
 *
 * `items` are the work items the session has, and `lost` those that another session took from it
 * since its last start. `ok` must agree with the exit status and the problems.
 */
function normaliseCrewCheck(raw: unknown, passed: boolean): CrewCheckReport {
  const report = normaliseValidation(raw, passed);
  if (
    report === null ||
    typeof report.revision !== "number" ||
    !Array.isArray(report.sessions) ||
    !(report.sessions as unknown[]).every(
      (session) =>
        isObject(session) &&
        text(session.name) &&
        text(session.crew) &&
        isHarness(session.harness) &&
        text(session.conversation) &&
        known(session.exists) &&
        known(session.running) &&
        known(session.socket) &&
        isWork(session),
    )
  ) {
    throw new Error("Unexpected coordination-kit crew check output");
  }
  return report as CrewCheckReport;
}

/**
 * Run `crew check [CREW...]`, which reads whether each session's conversation exists and runs and
 * whether the Codex control socket answers. It exits 0 when every check passes and 1 otherwise;
 * other exits and unexpected output throw.
 */
export function crewCheck(ports: Ports, root: string, crews: string[]): CrewCheckReport {
  const { output, status } = ckOutput(ports, root, ["crew", "check", ...crews], [0, 1]);
  return normaliseCrewCheck(output, status === 0);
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

/**
 * How a session launches by its ENTRY of the crew check: whether to create its conversation, or why
 * it cannot launch. FRESH is whether `start` chose the conversation just now.
 */
export function launchDecision(
  entry: CrewCheckEntry | undefined,
  { conversation, harness, name }: SessionEntry,
  fresh: boolean,
): { create: boolean } | { reason: string } {
  if (entry?.conversation !== conversation || entry.harness !== harness) {
    return { reason: "coordination-kit crew check does not list the session" };
  }
  if (entry.socket === false) {
    return { reason: "The Codex control socket does not answer" };
  }
  if (harness === "codex" && entry.exists === false) {
    return {
      reason:
        `Codex has no conversation ${conversation}. ` +
        `Run coordination-kit crew leave ${name}, then start to create another session`,
    };
  }
  // Vibe proves a conversation only while its frontend runs, so an unknown one resumes. Pi resumes or
  // creates one by the same option, and Pi Roam's server says it itself.
  if (entry.exists === null && (harness === "claude" || harness === "codex")) {
    return { reason: `Whether conversation ${conversation} exists is unknown` };
  }
  return { create: harness !== "codex" && (fresh || entry.exists === false) };
}

/** The store sections and wake pause of `status` that Workspace Kit reads. */
export interface CoordinationStore {
  /** Coordination Kit's store status: `absent` means nothing is recorded. */
  status: "available" | "absent" | "unavailable";
  reason?: string;
  pendingQuestions: { crew: string }[];
  activeHolds: { crew: string | null; scope: string }[];
  unread: { to: string }[];
  staleServers: { session: string }[];
  /** Whether workspace wakes are paused; null when `status` printed no report. */
  paused: boolean | null;
}

const STORE_STATES: readonly unknown[] = ["available", "absent", "unavailable"];

/**
 * Normalise `status --format json` output:
 *
 *   {"schema": 4, "root": ABS, "filters": {"address": ADDRESS|null},
 *    "store": {"status": "available"|"absent"|"unavailable", "reason"?},
 *    "pendingQuestions": [{"id", "crew", "session", ...}],
 *    "activeHolds": [{"id", "crew": ADDRESS|null, "scope", ...}],
 *    "unread": [{"id", "from", "to", "session", "wake"}],
 *    "staleServers": [{"session", "crew", "wake", "at"}],
 *    "complete": BOOLEAN, "wakes": {"paused": BOOLEAN}}
 *
 * A hold's `crew` is its owner, and its `scope` is `crew` (the owner itself), `crew:ADDRESS`,
 * `app:APP` or `work:APP:WORK_ID`. A stale server is a Claude session's wake server that runs code
 * which is no longer installed, so Coordination Kit refuses its wakes. `complete` is false when the
 * store is unavailable.
 */
export function normaliseCoordinationStatus(raw: unknown): CoordinationStore & { paused: boolean } {
  const invalid = (detail: string) =>
    new Error(`Unexpected coordination-kit status output: ${detail}`);
  if (!isObject(raw) || raw.schema !== 4) {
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
  const pendingQuestions = list("pendingQuestions", (question) => text(question.crew)).map(
    ({ crew }) => ({ crew: crew as string }),
  );
  const activeHolds = list(
    "activeHolds",
    (hold) => (hold.crew === null || text(hold.crew)) && text(hold.scope),
  ).map(({ crew, scope }) => ({ crew: crew as string | null, scope: scope as string }));
  const unread = list("unread", (message) => text(message.to)).map(({ to }) => ({
    to: to as string,
  }));
  const staleServers = list("staleServers", (server) => text(server.session)).map(
    ({ session }) => ({ session: session as string }),
  );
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
    staleServers,
    paused: raw.wakes.paused,
  };
}

/** One crew's Coordination Kit counts; each is null when unknown. */
export interface CrewCoordination {
  pendingQuestions: number | null;
  activeHolds: number | null;
  unread: number | null;
}

/** The coordination part of `status`: the store status and the counts of each selected crew. */
export interface CoordinationReport {
  status: CoordinationStore["status"];
  reason?: string;
  crews: Record<string, CrewCoordination>;
}

/** Count the pending questions of each of CREWS, the active holds on it and its unread messages. */
export function countCoordination(
  crewList: CrewList,
  crews: string[],
  store: CoordinationStore,
): CoordinationReport {
  const count = (matches: unknown[]) => (store.status === "unavailable" ? null : matches.length);
  return {
    status: store.status,
    ...(store.reason === undefined ? {} : { reason: store.reason }),
    crews: Object.fromEntries(
      crews.map((address) => {
        const { app } = crewEntry(crewList, address);
        return [
          address,
          {
            pendingQuestions: count(store.pendingQuestions.filter(({ crew }) => crew === address)),
            activeHolds: count(
              store.activeHolds.filter(
                ({ crew, scope }) =>
                  (scope === "crew" && crew === address) ||
                  scope === `crew:${address}` ||
                  scope === `app:${app}`,
              ),
            ),
            unread: count(store.unread.filter(({ to }) => to === address)),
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
    staleServers: [],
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

/** A problem for each of the sessions NAMES whose wake server runs replaced code. */
export function staleServerProblems(
  crewList: CrewList,
  store: CoordinationStore,
  names: string[],
): Problem[] {
  const stale = new Set(store.staleServers.map(({ session }) => session));
  return names
    .filter((name) => stale.has(name))
    .map((name) =>
      problem(
        "wake-server-stale",
        `${name}: the wake server runs a Coordination Kit that is no longer installed; ` +
          `reconnect /mcp in the session, or ${restartCommand(sessionEntry(crewList, name).name)}`,
        name,
      ),
    );
}

/**
 * Join CONVERSATION to CREW for its launch, also when it is a member. This counts as the session's
 * start. `crew join` prints `{schema, crew, session: {name, harness, conversation, ...},
 * items: ["APP:WORK_ID"], lost: [{item, session}], ...}`: the work items the session has, and those
 * that another session took from it since its last start.
 */
export function joinCrew(
  ports: Ports,
  root: string,
  { conversation, crew, harness }: Pick<SessionEntry, "conversation" | "crew" | "harness">,
): Work & { name: string } {
  const args = ["crew", "join", crew, "--harness", harness, "--conversation", conversation];
  const receipt = ckJson(ports, root, args);
  const session = isObject(receipt) && receipt.schema === 1 ? receipt.session : undefined;
  if (
    !isObject(receipt) ||
    receipt.crew !== crew ||
    !isWork(receipt) ||
    !isObject(session) ||
    session.harness !== harness ||
    session.conversation !== conversation ||
    !slug(session.name)
  ) {
    throw new Error("Unexpected coordination-kit crew join output");
  }
  const { items, lost } = receipt;
  return { name: session.name, items, lost };
}
