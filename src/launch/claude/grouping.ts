// The group of a Claude session: the repository of the directory in which it registered Remote
// Control. Claude reports the registration only in its pane, and a resumed conversation reattaches
// to its earlier one, so each registration that a command sees created is recorded.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { sessionArgs } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord } from "../../core/validate.ts";
import { sessionEntry } from "../sessionList.ts";
import type { SessionContext } from "../sessions/context.ts";
import { groupDirectory, movePathReason } from "../sessions/plan.ts";
import { frontendFile, readPrivateJson, writePrivate } from "../sessions/privateFile.ts";
import type { Trust } from "../sessions/trust.ts";
import type { Group, Regrouped, Session } from "../types.ts";
import { ClaudePane, FrontendExited, StepFailed } from "./pane.ts";

/** How long `start` waits for Claude to report its registration. */
const REGISTRATION_TIMEOUT_MS = 30000;
/** How long `start` waits for a session to be idle before the first step. */
const READY_TIMEOUT_MS = 30000;
/** How long a sequence that has begun waits for the session to be idle again. */
const IDLE_TIMEOUT_MS = 120000;
/** How long one step may take to show its result. */
const STEP_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 30000;
/** How long a session may take to change its directory. */
const MOVE_STEP_TIMEOUT_MS = 60000;
const MENU_ITEM = "Disconnect this session";
/** The most items between the menu's first selection and MENU_ITEM. */
const MENU_PRESSES = 3;

// Claude prints a result with at most one symbol before it. Quoted text does not match.
const RESULT = String.raw`^\s*(?:[^\s\w/"'\x60]\s+)?`;
const ACTIVE = new RegExp(String.raw`${RESULT}/remote-control is active\b`);
const DISCONNECTED = new RegExp(String.raw`${RESULT}Remote Control disconnected\b`);

type Shown = { state: "active"; id: string | undefined } | { state: "disconnected" };

/** The session ID in the URL of the registration message at INDEX, which can wrap. */
function registrationId(lines: string[], index: number): string | undefined {
  let text = lines[index]!.trimEnd();
  for (const line of lines.slice(index + 1, index + 5)) {
    const next = line.trim();
    if (!next || (text.includes("session_") && !/^[A-Za-z0-9]+$/.test(next))) {
      break;
    }
    text += next;
  }
  return /session_[A-Za-z0-9]+/.exec(text)?.[0];
}

/** Each registration change that LINES show, oldest first. */
function registrations(lines: string[]): Shown[] {
  return lines.flatMap((line, index): Shown[] => {
    if (ACTIVE.test(line)) {
      return [{ state: "active", id: registrationId(lines, index) }];
    }
    return DISCONNECTED.test(line) ? [{ state: "disconnected" }] : [];
  });
}

interface Registration {
  /** The session ID in the registration's URL. */
  registration: string;
  /** Where Claude created it. */
  directory: string;
  at: string;
  /** The frontend that last showed it. Another process can have another registration. */
  pid: number;
  /** Tells that frontend from a later process with its PID. */
  startTime?: string;
}

/** The records of the session's conversation and of those it was cleared from. */
function readRecords({ sessionList, stateDir }: SessionContext, session: Session): Registration[] {
  const { clearedFrom } = sessionEntry(sessionList, session.name);
  return [session.conversation, ...clearedFrom.toReversed()].flatMap((id) => {
    const record = readPrivateJson(frontendFile(stateDir, id, "registration.json"));
    return isRecord(record) &&
      typeof record.registration === "string" &&
      typeof record.directory === "string" &&
      typeof record.at === "string" &&
      typeof record.pid === "number"
      ? [record as unknown as Registration]
      : [];
  });
}

/** Record a registration of SESSION, which AT says was created earlier. */
function writeRecord(
  { ports, stateDir }: SessionContext,
  session: Session,
  registration: string,
  directory: string,
  at = new Date(ports.now()).toISOString(),
): void {
  const record = {
    registration,
    directory,
    at,
    pid: session.frontendPid,
    startTime: session.frontendStartTime,
  };
  writePrivate(
    frontendFile(stateDir, session.conversation, "registration.json"),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

const launchDirectory = (session: Session): string => session.launchCwd ?? session.cwd;
const none = (reason: string): Group => ({ state: "none", directory: null, reason });
const unverified = (reason: string, directory: string | null = null): Group => ({
  state: "unverified",
  directory,
  reason,
});

export function openPane(
  { observe, ports }: SessionContext,
  session: Pick<Session, "address" | "harness" | "name" | "pane">,
): ClaudePane {
  return new ClaudePane(ports, session, String(session.pane), () => observe(session.name));
}

export function inspectClaude(context: SessionContext, session: Session): Group {
  if (!context.settings.claude.remoteControl) {
    return none("Remote Control is off");
  }
  if (!session.remoteRequested) {
    return none("The session was launched without Remote Control");
  }
  let shown: Shown | undefined;
  try {
    shown = registrations(openPane(context, session).history()).at(-1);
  } catch (error) {
    return unverified(`The pane cannot be read: ${errorMessage(error)}`);
  }
  if (shown?.state === "disconnected") {
    return unverified("Remote Control is disconnected");
  }
  const record = readRecords(context, session).find(
    ({ pid, startTime }) => pid === session.frontendPid && startTime === session.frontendStartTime,
  );
  if (!record || (shown?.id !== undefined && shown.id !== record.registration)) {
    return unverified("Where this session registered is not recorded");
  }
  const { directory } = record;
  return directory === launchDirectory(session)
    ? { state: "verified", directory }
    : unverified(`The session registered in ${directory}`, directory);
}

/** Run one named step, so that a failure says where the sequence stopped. */
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof StepFailed
      ? new StepFailed(`${name}: ${error.message}`, { cause: error })
      : error;
  }
}

async function disconnect(pane: ClaudePane, readyMs: number): Promise<void> {
  const disconnected = pane.count(DISCONNECTED);
  const active = pane.count(ACTIVE);
  await pane.submit("/remote-control", readyMs, { idle: true });
  const opened = await pane.until(
    STEP_TIMEOUT_MS,
    () =>
      pane.menuSelection(MENU_ITEM) ??
      (pane.count(ACTIVE) > active ? ("connected" as const) : null),
  );
  if (opened === null) {
    throw new StepFailed("The Remote Control menu did not open");
  }
  if (opened === "connected") {
    throw new StepFailed(
      "Remote Control was off, and Claude connected it in the current directory",
    );
  }
  let selected: string = opened;
  try {
    for (let press = 0; press < MENU_PRESSES && selected !== MENU_ITEM; press++) {
      const previous = selected;
      pane.menuKey(MENU_ITEM, previous, "Up");
      // eslint-disable-next-line no-await-in-loop
      const moved = await pane.until(STEP_TIMEOUT_MS, () => {
        const now = pane.menuSelection(MENU_ITEM);
        return now === previous ? null : now;
      });
      if (moved === null) {
        throw new StepFailed("The selection in the Remote Control menu did not move");
      }
      selected = moved;
    }
    pane.menuKey(MENU_ITEM, MENU_ITEM, "Enter");
  } catch (error) {
    pane.closeMenu(MENU_ITEM);
    throw error;
  }
  await pane.expectMore(DISCONNECTED, disconnected, STEP_TIMEOUT_MS, "the disconnection");
}

async function rename(pane: ClaudePane, title: string, readyMs: number): Promise<void> {
  const renamed = new RegExp(String.raw`${RESULT}Session renamed to:?\s*${title}(?:\s|$)`);
  const before = pane.count(renamed);
  await pane.submit(`/rename ${title}`, readyMs, { idle: true });
  await pane.expectMore(renamed, before, STEP_TIMEOUT_MS, "the name");
}

/**
 * Wait for the process to be in DIRECTORY after a `/cd`. With TRUST, answer Claude's question
 * whether to trust it.
 */
export async function arriveIn(pane: ClaudePane, directory: string, trust?: Trust): Promise<void> {
  const arrived = () => (pane.directory() === directory ? "arrived" : null);
  const look = () =>
    pane.until(
      MOVE_STEP_TIMEOUT_MS,
      () => arrived() ?? (trust && pane.trustSelection(directory) ? "trust" : null),
    );
  let shown = await look();
  while (shown === "trust") {
    // eslint-disable-next-line no-await-in-loop
    await pane.answerTrust(trust!, directory);
    // eslint-disable-next-line no-await-in-loop
    shown = await look();
  }
  if (shown === null) {
    throw new StepFailed(pane.view().obstacle ?? "The session did not change its directory");
  }
}

/** Type `/cd DIRECTORY` once and wait for the process to be there; see arriveIn. */
export async function moveSession(
  pane: ClaudePane,
  directory: string,
  readyMs: number,
  idle: boolean,
  trust?: Trust,
): Promise<void> {
  await pane.submit(`/cd ${directory}`, readyMs, { idle, unlessIn: directory });
  await arriveIn(pane, directory, trust);
}

/** The top directory of the Git repository of DIRECTORY, or null without one. */
function repository(directory: string): string | null {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  try {
    return execFileSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("git is not installed or not on PATH", { cause: error });
    }
    return null;
  }
}

/**
 * Prepare the group directory of LAUNCH-CWD. Its settings exclude the instruction files of
 * LAUNCH-CWD, which Claude otherwise loads from the parents of a `/cd` target. LAUNCH-CWD is the
 * resolved root, and the caller has checked the path with movePathReason, so it holds no glob
 * characters. Returns why the directory cannot serve, or null.
 */
function groupDirectoryReason(launchCwd: string): string | null {
  const directory = groupDirectory(launchCwd);
  const claude = resolve(directory, ".claude");
  const settings = resolve(claude, "settings.json");
  const text = JSON.stringify({ claudeMdExcludes: [resolve(launchCwd, "**")] });
  try {
    for (const [path, only] of [
      [dirname(directory), null],
      [directory, ".claude"],
      [claude, "settings.json"],
    ] as const) {
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        mkdirSync(path, { mode: 0o700 });
      }
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
        return `${path} is not an owned directory`;
      }
      const other = only === null ? undefined : readdirSync(path).find((name) => name !== only);
      if (other !== undefined) {
        return `${resolve(path, other)} does not belong in the group directory; remove it`;
      }
    }
    if (repository(directory) !== repository(launchCwd)) {
      return `${directory} is not in the Git repository of ${launchCwd}`;
    }
    const stat = lstatSync(settings, { throwIfNoEntry: false });
    if (!stat?.isFile() || readFileSync(settings, "utf8") !== text) {
      writePrivate(settings, text);
    }
    return null;
  } catch (error) {
    return `${directory} cannot be used: ${errorMessage(error)}`;
  }
}

/**
 * Give the session a new registration, created in the directory VIA, and record it for the launch
 * directory, which is in the same repository. The session moves to VIA first and stays there. Then
 * name it over the new connection, without which Claude can title it after the machine. Returns why
 * that failed, or null: the registration is recorded, so nothing repeats it.
 */
async function reconnect(
  context: SessionContext,
  pane: ClaudePane,
  session: Session,
  readyMs: number,
  via: string,
): Promise<string | null> {
  const before = registrations(pane.history());
  let ready = readyMs;
  if (before.at(-1)?.state !== "disconnected") {
    await step("Disconnect Remote Control", () => disconnect(pane, ready));
    ready = IDLE_TIMEOUT_MS;
  }
  await step("Move to the group directory", () => moveSession(pane, via, ready, true));
  await step("Reconnect Remote Control", async () => {
    if (pane.directory() !== via) {
      throw new StepFailed(`The session is not in ${via}`);
    }
    const known = new Set(before.map((shown) => (shown.state === "active" ? shown.id : undefined)));
    // Claude sends an argument to the session as a message.
    await pane.submit("/remote-control", ready, { idle: true });
    const created = await pane.until(CONNECT_TIMEOUT_MS, () => {
      const shown = registrations(pane.history()).at(-1);
      return shown?.state === "active" && !known.has(shown.id) ? shown.id : null;
    });
    if (created === null) {
      pane.closeMenu(MENU_ITEM);
      throw new StepFailed("Claude showed no new registration");
    }
    if (pane.directory() !== via) {
      throw new StepFailed(`The session left ${via} while it registered`);
    }
    writeRecord(context, pane.session!, created, launchDirectory(session));
  });
  const { title } = session;
  try {
    await step("Rename the session", () => rename(pane, title, IDLE_TIMEOUT_MS));
    return null;
  } catch (error) {
    if (error instanceof FrontendExited) {
      throw error;
    }
    return `${errorMessage(error)}. To finish, type /rename ${title} in the session once it is idle`;
  }
}

export async function applyClaude(context: SessionContext, session: Session): Promise<Regrouped> {
  const { cwd, name } = session;
  const directory = launchDirectory(session);
  const pane = openPane(context, session);
  const skipped = (reason: string): Regrouped => ({
    action: "skipped",
    reason,
    group: inspectClaude(context, session),
  });
  let returning = false;
  let unnamed: string | null = null;
  try {
    const from = pane.directory();
    if (from === null) {
      return skipped("The session could not be verified");
    }
    let group = inspectClaude(context, session);
    const reconnects = group.state === "unverified";
    // A stranded session is already in the repository of its group.
    const moves = reconnects && from === cwd && directory !== cwd;
    const via = moves ? groupDirectory(directory) : from;
    const unsupported =
      from === cwd && !moves
        ? null
        : (movePathReason(cwd) ??
          (moves ? (movePathReason(via) ?? groupDirectoryReason(directory)) : null));
    if (unsupported) {
      return skipped(unsupported);
    }
    if (reconnects) {
      unnamed = await reconnect(context, pane, session, 0, via);
      group = { state: "verified", directory };
    }
    returning = true;
    const readyMs = pane.touched ? IDLE_TIMEOUT_MS : 0;
    await step("Move to the working directory", () => moveSession(pane, cwd, readyMs, true));
    return unnamed === null
      ? { action: "regrouped", group }
      : { action: "failed", reason: unnamed, group };
  } catch (error) {
    if (!pane.touched && error instanceof StepFailed) {
      return skipped(error.message);
    }
    if (error instanceof FrontendExited) {
      const reason = "The session ended";
      return { action: "failed", reason, group: none(reason) };
    }
    let at: string | null = null;
    try {
      at = pane.directory();
      if (at !== null && at !== cwd && !returning) {
        await moveSession(pane, cwd, IDLE_TIMEOUT_MS, true);
        at = cwd;
      }
    } catch {
      // The first failure is the one to report, with the last known directory.
    }
    const failed = [...(unnamed === null ? [] : [unnamed]), errorMessage(error)].join(". ");
    const reason =
      `${failed}. The session is in ${at ?? "an unverified directory"}. ` +
      `To finish, run session regroup ${sessionArgs(session)} once it is idle`;
    const now = context.observe(name);
    return {
      action: "failed",
      reason,
      group: now?.frontendPid !== undefined ? inspectClaude(context, now) : unverified(reason),
    };
  }
}

/** Whether a turn runs in the session. */
function showsBusy(pane: ClaudePane): boolean {
  try {
    return pane.view().busy;
  } catch {
    return false;
  }
}

/**
 * Verify the group of a session that `start` launched or continues, and correct it. FRESH is
 * whether the launch created the conversation.
 */
export async function establishClaude(
  context: SessionContext,
  session: Session,
  fresh: boolean,
): Promise<Regrouped> {
  if (!context.settings.claude.remoteControl) {
    return { action: "unchanged", group: none("Remote Control is off") };
  }
  const directory = launchDirectory(session);
  const pane = openPane(context, session);
  const verified: Group = { state: "verified", directory };
  let shown = false;
  try {
    // Only the visible screen counts: an earlier process can have left its registration in the
    // scrollback of a relaunched pane.
    const active = await pane.until(REGISTRATION_TIMEOUT_MS, () =>
      pane.directory() === null
        ? null
        : registrations(pane.view().lines).findLast((found) => found.state === "active"),
    );
    if (!active) {
      throw new StepFailed("Claude did not report Remote Control within 30 seconds");
    }
    shown = true;
    const { id } = active;
    const known = readRecords(context, session).find(
      (record) => record.registration === id && record.directory === directory,
    );
    if (id !== undefined && (known || (fresh && pane.directory() === directory))) {
      writeRecord(context, pane.session!, id, directory, known?.at);
      return { action: "unchanged", group: verified };
    }
    // An interrupted regroup leaves the session in the group directory.
    const via = pane.directory() ?? directory;
    const unnamed = await reconnect(context, pane, session, READY_TIMEOUT_MS, via);
    return unnamed === null
      ? { action: "regrouped", group: verified }
      : { action: "failed", reason: unnamed, group: verified };
  } catch (error) {
    if (error instanceof FrontendExited) {
      throw error;
    }
    const reason = errorMessage(error);
    const busy = shown && !pane.touched ? showsBusy(pane) : false;
    return {
      action: busy ? "skipped" : "failed",
      reason,
      ...(busy ? { busy: true as const } : {}),
      group: unverified(reason),
    };
  }
}
