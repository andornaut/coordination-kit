import { isAbsolute, resolve } from "node:path";

import { installedMessaging } from "./delivery/installedKits.ts";
import { jsonArgs, operatorEnv, processFailure, runKit } from "./delivery/kitProcess.ts";
import { normaliseProblems, type Problem, problem, restartCommand } from "./problems.ts";
import { Refusal } from "./refusal.ts";
import type {
  AppEntry,
  CkPort,
  CrewCheckEntry,
  CrewCheckReport,
  CrewEntry,
  CrewList,
  FrontendProof,
  Harness,
  Layout,
  Ports,
  ProcessResult,
  Request,
  SessionEntry,
  Work,
} from "./types.ts";
import { errorMessage, isObject, isText } from "./values.ts";

// Workspace Kit reads Coordination Kit state only through the installed CLI.
// Each normalise function below is the one place that knows a command's JSON shape.

export const HARNESSES: readonly Harness[] = ["claude", "codex", "vibe", "pi", "pi-roam"];
const absolute = (value: unknown): value is string => isText(value) && isAbsolute(value);
/** Coordination Kit's slug rule, which app IDs, crew names and session names follow. */
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const isSlug = (value: unknown): value is string =>
  typeof value === "string" && SLUG.test(value);
/** Coordination Kit's canonical conversation ID: a lowercase UUID. */
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isConversation = (value: unknown): value is string =>
  typeof value === "string" && CONVERSATION_ID.test(value);
const conversationIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isConversation) && new Set(value).size === value.length;
export const isHarness = (value: unknown): value is Harness =>
  typeof value === "string" && (HARNESSES as readonly string[]).includes(value);

/**
 * The default CLI port: run the workspace's installed Coordination Kit. The timeout covers
 * `wake pause`, which waits up to 30 seconds for in-flight wakes before it answers.
 */
const installedCk: CkPort = (root, args, env) =>
  runKit(installedMessaging(root), ["--root", root, ...jsonArgs(args)], env, 60000);

/** The control socket of the Codex app server, or throw without one. */
export function codexSocket({ codexControlSocket }: Pick<CrewList, "codexControlSocket">): string {
  if (codexControlSocket === null) {
    throw new Error("crew list reports no Codex control socket");
  }
  return codexControlSocket;
}

function runCk(ports: Ports, root: string, args: string[]): ProcessResult {
  return (ports.ck ?? installedCk)(root, args, operatorEnv(ports.env ?? process.env));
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

const invalidCrewList = (detail: string) =>
  new Error(`Unexpected coordination-kit crew list output: ${detail}`);

/** The instructions file of the app or crew NAME, null when it is missing or none applies. */
function instructionsOf({ instructions }: Record<string, unknown>, name: string): string | null {
  if (instructions === null || absolute(instructions)) {
    return instructions;
  }
  throw invalidCrewList(`${name}: invalid instructions path`);
}

/** The session MEMBER of CREW, the one at INDEX of its sessions. */
function crewSession(crew: CrewEntry, member: unknown, index: number): SessionEntry {
  const { address, app, claudeLaunchCwd, codexNativeCwd, cwd } = crew;
  const frontend = isObject(member) ? frontendProof(member.frontend) : undefined;
  if (
    !isObject(member) ||
    !isSlug(member.name) ||
    !isHarness(member.harness) ||
    !isConversation(member.conversation) ||
    member.lead !== (index === 0) ||
    !conversationIds(member.clearedFrom) ||
    !conversationIds(member.codexResetFrom) ||
    frontend === undefined
  ) {
    throw invalidCrewList(`${address}: session ${isObject(member) ? String(member.name) : index}`);
  }
  const { clearedFrom, codexResetFrom, conversation, harness, name } = member;
  return {
    name,
    crew: address,
    app,
    harness,
    conversation,
    lead: index === 0,
    clearedFrom: [...clearedFrom],
    codexResetFrom: [...codexResetFrom],
    frontend,
    cwd,
    codexNativeCwd,
    claudeLaunchCwd,
  };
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
  if (!isObject(raw) || raw.schema !== 1) {
    throw invalidCrewList("schema");
  }
  if (typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    throw invalidCrewList("revision");
  }
  const { codexControlSocket, revision, root, stateDir } = raw;
  if (!absolute(root)) {
    throw invalidCrewList("root");
  }
  if (!absolute(stateDir)) {
    throw invalidCrewList("stateDir");
  }
  if (codexControlSocket !== null && !absolute(codexControlSocket)) {
    throw invalidCrewList("codexControlSocket");
  }
  if (!Array.isArray(raw.apps)) {
    throw invalidCrewList("apps");
  }
  const apps: Record<string, AppEntry> = {};
  for (const entry of raw.apps as unknown[]) {
    if (!isObject(entry) || !isSlug(entry.app) || Object.hasOwn(apps, entry.app)) {
      throw invalidCrewList(`app ${isObject(entry) ? String(entry.app) : undefined}`);
    }
    const { app } = entry;
    apps[app] = { instructions: instructionsOf(entry, `app ${app}`) };
  }
  if (!Array.isArray(raw.crews)) {
    throw invalidCrewList("crews");
  }
  const crews: Record<string, CrewEntry> = {};
  const sessions: Record<string, SessionEntry> = {};
  const conversations = new Set<string>();
  for (const entry of raw.crews as unknown[]) {
    if (!isObject(entry) || !isText(entry.address)) {
      throw invalidCrewList("address");
    }
    const { address, app, base, cwd } = entry;
    const claudeLaunchCwd = entry.claudeLaunchCwd as string;
    const codexNativeCwd = entry.codexNativeCwd as string;
    if (
      Object.hasOwn(crews, address) ||
      !isText(app) ||
      !Object.hasOwn(apps, app) ||
      !isSlug(base) ||
      !absolute(cwd) ||
      ![cwd, root].includes(codexNativeCwd) ||
      ![cwd, root].includes(claudeLaunchCwd) ||
      !Array.isArray(entry.sessions)
    ) {
      throw invalidCrewList(address);
    }
    const crew: CrewEntry = {
      address,
      app,
      base,
      cwd,
      codexNativeCwd,
      claudeLaunchCwd,
      instructions: instructionsOf(entry, address),
      sessions: [],
    };
    crews[address] = crew;
    for (const [index, member] of (entry.sessions as unknown[]).entries()) {
      const session = crewSession(crew, member, index);
      const { conversation, name } = session;
      if (Object.hasOwn(sessions, name) || conversations.has(conversation)) {
        throw invalidCrewList(`${address}: session ${name}`);
      }
      conversations.add(conversation);
      crew.sessions.push(name);
      sessions[name] = session;
    }
  }
  for (const { address, app, claudeLaunchCwd, codexNativeCwd, cwd } of Object.values(crews)) {
    if (
      (codexNativeCwd !== cwd || claudeLaunchCwd !== cwd) &&
      Object.values(crews).filter((crew) => crew.app === app).length !== 1
    ) {
      throw invalidCrewList(`${address}: only the crew of a single-crew app uses the root`);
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
 * The workspace root and Workspace Kit's state directory. Each kit keeps its state in `<root>/.<kit>/`,
 * and the `stateDir` of `crew list` is Coordination Kit's.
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
    throw new Refusal("session-unknown", `no session ${name}`, { session: name });
  }
  return crewList.sessions[name]!;
}

/** The entry of the crew ADDRESS, or a refusal. */
export function crewEntry(crewList: CrewList, address: string): CrewEntry {
  if (!Object.hasOwn(crewList.crews, address)) {
    throw new Refusal("crew-unknown", `no crew ${address}`, { crew: address });
  }
  return crewList.crews[address]!;
}

type Selection = Pick<Request, "addresses" | "harness" | "names">;

/** The crews of ADDRESS, a crew or an app, which means all its crews. A refusal when it is neither. */
function crewsAt(crewList: CrewList, address: string): CrewEntry[] {
  if (Object.hasOwn(crewList.crews, address)) {
    return [crewEntry(crewList, address)];
  }
  const crews = Object.values(crewList.crews).filter(({ app }) => app === address);
  if (!crews.length) {
    const hint = Object.hasOwn(crewList.sessions, address)
      ? `. It is a session: use --session ${address}`
      : "";
    throw new Refusal("address-unknown", `no crew or app ${address}${hint}`, { address });
  }
  return crews;
}

const selectsAll = ({ addresses, names }: Selection) => !addresses.length && !names.length;

/** The sorted names of the sessions a request selects, by default every one. */
export function selectedSessions(crewList: CrewList, selection: Selection): string[] {
  const { addresses, harness, names } = selection;
  const selected = selectsAll(selection)
    ? Object.keys(crewList.sessions)
    : [
        ...addresses.flatMap((address) =>
          crewsAt(crewList, address).flatMap(({ sessions }) => sessions),
        ),
        ...names.map((name) => sessionEntry(crewList, name).name),
      ];
  return [...new Set(selected)]
    .filter((name) => harness === undefined || crewList.sessions[name]?.harness === harness)
    .sort();
}

/** The crews a request names itself or by a session, by default every one, whatever its harness is. */
export function namedCrews(crewList: CrewList, selection: Selection): CrewEntry[] {
  if (selectsAll(selection)) {
    return Object.values(crewList.crews);
  }
  const { addresses, names } = selection;
  return [
    ...new Set([
      ...addresses.flatMap((address) => crewsAt(crewList, address)),
      ...names.map((name) => crewEntry(crewList, sessionEntry(crewList, name).crew)),
    ]),
  ];
}

/** The named crews, and with a harness only those that have a session of it. */
export function selectedCrews(crewList: CrewList, selection: Selection): CrewEntry[] {
  const { harness } = selection;
  return namedCrews(crewList, selection).filter(
    ({ sessions }) =>
      harness === undefined ||
      sessions.some((name) => crewList.sessions[name]?.harness === harness),
  );
}

/** An app of `work list`. REASON says why it could not be read, and MAIN is its default branch's commit. */
export interface WorkApp {
  app: string;
  checkout: string;
  reason: string | null;
  main: string | null;
}

/** An open work item. SESSION is the one that has it. */
export interface WorkItem {
  id: string;
  app: string;
  title: string;
  milestone: string;
  blocked: boolean;
  session: string | null;
}

export interface WorkList {
  apps: WorkApp[];
  items: WorkItem[];
  /** Whether Coordination Kit could read its store, which has the progress of the items. */
  storeRead: boolean;
}

/**
 * Read the open work of every app with `work list --all`:
 *
 *   {"apps": [{"app", "checkout": ABS, "reason": TEXT|null, "main": SHA|null, ...}],
 *    "items": [{"id", "app", "title", "milestone", "blocked", "assignee": {"session"}|null, ...}],
 *    "store": {"status"}, ...}
 *
 * It exits 1 after its report when it could not read an app or the store.
 */
export function readWorkList(ports: Ports, root: string): WorkList {
  const { output } = ckOutput(ports, root, ["work", "list", "--all"], [0, 1]);
  const { apps, items, store } = isObject(output) ? output : {};
  const textOrNull = (value: unknown) => value === null || isText(value);
  const isApp = (entry: unknown) =>
    isObject(entry) &&
    isText(entry.app) &&
    absolute(entry.checkout) &&
    textOrNull(entry.reason) &&
    textOrNull(entry.main);
  const isItem = (entry: unknown) =>
    isObject(entry) &&
    [entry.id, entry.app, entry.title, entry.milestone].every(isText) &&
    typeof entry.blocked === "boolean" &&
    (entry.assignee === null || (isObject(entry.assignee) && isText(entry.assignee.session)));
  if (
    !Array.isArray(apps) ||
    !Array.isArray(items) ||
    !isObject(store) ||
    !(apps as unknown[]).every(isApp) ||
    !(items as unknown[]).every(isItem)
  ) {
    throw new Error("Unexpected coordination-kit work list output");
  }
  return {
    apps: (apps as WorkApp[]).map(({ app, checkout, main, reason }) => ({
      app,
      checkout,
      main,
      reason,
    })),
    items: (items as (WorkItem & { assignee: { session: string } | null })[]).map(
      ({ app, assignee, blocked, id, milestone, title }) => ({
        id,
        app,
        title,
        milestone,
        blocked,
        session: assignee?.session ?? null,
      }),
    ),
    storeRead: store.status !== "unavailable",
  };
}

interface Question {
  id: string;
  crew: string;
  /** The session that asked, null when it has left. */
  session: string | null;
  state: string;
}

const isQuestion = (value: unknown): value is Question =>
  isObject(value) &&
  isText(value.id) &&
  isText(value.crew) &&
  (value.session === null || isText(value.session)) &&
  isText(value.state);

/** Normalise `question list` output: `{"schema": 1, "questions": [Question...]}`. */
function normaliseQuestionList(raw: unknown): Question[] {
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

/** Normalise `wake pause` and `wake resume` output, `{"schema": 1, "paused": BOOLEAN}`. */
function normaliseWakeState(raw: unknown): boolean {
  if (!isObject(raw) || raw.schema !== 1 || typeof raw.paused !== "boolean") {
    throw new Error("Unexpected coordination-kit wake output");
  }
  return raw.paused;
}

export interface WakeControl {
  paused: () => boolean;
  set: (paused: boolean) => void;
}

/** Wake control through the CLI: `status` reports the wake pause as `wakes.paused`. */
export function wakeControl(ports: Ports, root: string): WakeControl {
  return {
    paused: () => {
      const { paused, reason } = readCoordinationStore(ports, root);
      if (paused === null) {
        throw new Error(`coordination-kit status did not report the wake pause: ${String(reason)}`);
      }
      return paused;
    },
    set: (paused) => {
      const args = ["wake", paused ? "pause" : "resume"];
      if (normaliseWakeState(ckJson(ports, root, args)) !== paused) {
        throw new Error(`coordination-kit ${args.join(" ")} was not confirmed`);
      }
    },
  };
}

type Validation = Record<string, unknown> & {
  ok: boolean;
  problems: Problem[];
  warnings: Problem[];
};

/**
 * Normalise a Coordination Kit validation result, `{"schema": 1, "ok": BOOLEAN, "problems",
 * "warnings", ...}`, which exits 0 when ok and 1 otherwise. Returns it with its problems and
 * warnings normalised, or null when `ok` disagrees with the exit status or with its problems.
 */
function normaliseValidation(raw: unknown, passed: boolean): Validation | null {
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
  value.items.every(isText) &&
  Array.isArray(value.lost) &&
  (value.lost as unknown[]).every(
    (lost) => isObject(lost) && isText(lost.item) && isText(lost.session),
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
        isText(session.name) &&
        isText(session.crew) &&
        isHarness(session.harness) &&
        isText(session.conversation) &&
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

/** The items of session NAME in a crew check, which must precede the session's start. */
export function workOf({ sessions }: Pick<CrewCheckReport, "sessions">, name: string): Work {
  const { items = [], lost = [] } = sessions.find((session) => session.name === name) ?? {};
  return { items, lost };
}

/** A `coordination-kit check` report, or {error} when the call failed or printed anything else. */
type CoordinationCheck = Validation | { error: string };

/** Run `coordination-kit check`, which validates each app's work files and documentation. */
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
  // creates one by the same option, and Pi Roam's server reports a missing one when it is observed.
  if (entry.exists === null && (harness === "claude" || harness === "codex")) {
    return { reason: `Whether conversation ${conversation} exists is unknown` };
  }
  return { create: harness !== "codex" && (fresh || entry.exists === false) };
}

/** The store sections and wake pause of `status` that Workspace Kit reads. */
interface CoordinationStore {
  /** Coordination Kit's store status: `absent` means nothing is recorded. */
  status: "available" | "absent" | "unavailable";
  reason?: string;
  pendingQuestions: { crew: string }[];
  unread: { to: string }[];
  staleServers: { session: string }[];
  /** Whether workspace wakes are paused; null when `status` printed no report. */
  paused: boolean | null;
}

const STORE_STATES: readonly unknown[] = ["available", "absent", "unavailable"];

/**
 * Normalise `status --format json` output:
 *
 *   {"schema": 5, "root": ABS, "filters": {"addresses": [ADDRESS]},
 *    "store": {"status": "available"|"absent"|"unavailable", "reason"?},
 *    "pendingQuestions": [{"id", "crew", "session", ...}],
 *    "unread": [{"id", "from", "to", "session", "wake"}],
 *    "staleServers": [{"session", "crew", "wake", "at"}],
 *    "complete": BOOLEAN, "wakes": {"paused": BOOLEAN}}
 *
 * A stale server is a Claude session's wake server that runs code which is no longer installed, so
 * Coordination Kit refuses its wakes. `complete` is false when the store is unavailable.
 */
function normaliseCoordinationStatus(raw: unknown): CoordinationStore & { paused: boolean } {
  const invalid = (detail: string) =>
    new Error(`Unexpected coordination-kit status output: ${detail}`);
  if (!isObject(raw) || raw.schema !== 5) {
    throw invalid("schema");
  }
  if (!absolute(raw.root)) {
    throw invalid("root");
  }
  const addresses = isObject(raw.filters) ? raw.filters.addresses : null;
  if (!Array.isArray(addresses) || !(addresses as unknown[]).every(isText)) {
    throw invalid("filters");
  }
  const { store } = raw;
  if (
    !isObject(store) ||
    !STORE_STATES.includes(store.status) ||
    !(store.reason === undefined || isText(store.reason))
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
  const pendingQuestions = list("pendingQuestions", (question) => isText(question.crew)).map(
    ({ crew }) => ({ crew: crew as string }),
  );
  const unread = list("unread", (message) => isText(message.to)).map(({ to }) => ({
    to: to as string,
  }));
  const staleServers = list("staleServers", (server) => isText(server.session)).map(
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
    unread,
    staleServers,
    paused: raw.wakes.paused,
  };
}

/** One crew's Coordination Kit counts; each is null when unknown. */
interface CrewCoordination {
  pendingQuestions: number | null;
  unread: number | null;
}

/** The coordination part of `status`: the store status and the counts of each selected crew. */
interface CoordinationReport {
  status: CoordinationStore["status"];
  reason?: string;
  crews: Record<string, CrewCoordination>;
}

/** Count the pending questions of each of CREWS and its unread messages. */
export function countCoordination(crews: string[], store: CoordinationStore): CoordinationReport {
  const count = (matches: unknown[]) => (store.status === "unavailable" ? null : matches.length);
  return {
    status: store.status,
    ...(store.reason === undefined ? {} : { reason: store.reason }),
    crews: Object.fromEntries(
      crews.map((address) => [
        address,
        {
          pendingQuestions: count(store.pendingQuestions.filter(({ crew }) => crew === address)),
          unread: count(store.unread.filter(({ to }) => to === address)),
        },
      ]),
    ),
  };
}

/**
 * Read the workspace's store and wake pause with one `status --format json`, which reads only the store
 * and the configuration and runs no Git command. Coordination Kit prints its report also when it exits
 * non-zero because it could not read a source. A failed call, unexpected output or an unavailable store
 * is `unavailable` with its reason and no entries. Only a printed report gives the wake pause.
 */
export function readCoordinationStore(ports: Ports, root: string): CoordinationStore {
  const unknown = (reason: string, paused: boolean | null = null): CoordinationStore => ({
    status: "unavailable",
    reason,
    pendingQuestions: [],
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
  let output: unknown;
  try {
    output = JSON.parse(result.stdout ?? "");
  } catch {
    return unknown(
      result.error || result.status !== 0 ? processFailure(result) : "printed invalid JSON",
    );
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
        "the wake server runs a Coordination Kit that is no longer installed; " +
          `reconnect /mcp in the session, or run ${restartCommand(sessionEntry(crewList, name).name)}`,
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
    !isSlug(session.name)
  ) {
    throw new Error("Unexpected coordination-kit crew join output");
  }
  const { items, lost } = receipt;
  return { name: session.name, items, lost };
}

/** The LEAD of CREW after a transfer, and the one before, which is the same when it led already. */
export interface LeadChange {
  crew: string;
  lead: string;
  previous: string;
}

/** Make the session of HARNESS the lead of each of CREWS. Either every crew changes or none. */
export function transferLead(
  ports: Ports,
  root: string,
  crews: string[],
  harness: Harness,
): LeadChange[] {
  const receipt = ckJson(ports, root, ["crew", "transfer", ...crews, "--harness", harness]);
  const changes = isObject(receipt) && receipt.schema === 1 ? receipt.crews : undefined;
  const isChange = (value: unknown): value is LeadChange =>
    isObject(value) &&
    isText(value.crew) &&
    crews.includes(value.crew) &&
    isSlug(value.lead) &&
    isSlug(value.previous);
  if (!Array.isArray(changes) || changes.length !== crews.length || !changes.every(isChange)) {
    throw new Error("Unexpected coordination-kit crew transfer output");
  }
  return changes.map(({ crew, lead, previous }) => ({ crew, lead, previous }));
}
