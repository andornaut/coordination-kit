// `wake next`: what the wake service runs for a session when its client connects, when one of the
// files that the last run named changes, and when the client leaves. It finds the session again each
// time, so a rename, a `/clear` or a later join applies, and prints the wakes to announce and the
// files to watch. src/service/server.ts describes its input and output. The `/clear` hook of a Claude
// session runs it too, with the hook's own input, to move the session to the new conversation.
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { claudeArchived } from "../../adapters/claude/archive.ts";
import { claudeProjectsDir } from "../../adapters/claude/lineage.ts";
import {
  connectionLive,
  readConnection,
  removeConnection,
  writeConnection,
} from "../../adapters/shared/connection.ts";
import { actFile, lastAct, recordAct } from "../../adapters/shared/kitAct.ts";
import {
  type FrontendProcess,
  processDirectory,
  processFrontend,
  processIdentity,
} from "../../adapters/shared/process.ts";
import {
  connectionPath,
  readWakeFile,
  wakeFilePath,
  wakeText,
} from "../../adapters/shared/wakeFile.ts";
import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Handler, type Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import type { ModelConfig } from "../../core/configuration/launch.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import {
  wakePauseFile,
  withWorkspaceWake,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord } from "../../core/validate.ts";
import { configuredModel, followCleared, piRoamRuns, scheduleStop } from "../../launch/index.ts";
import type { SessionRecord } from "../../registry/schema.ts";
import {
  isLead,
  sessionNamed,
  sessionsAt,
  sessionWithConversation,
} from "../../registry/sessions.ts";
import { readRegistry } from "../../registry/store.ts";
import { clearedClaudeSession, moveClearedSession } from "../../store/context.ts";
import { storeWaiting, storeWakeWaiting } from "../../store/messages/service.ts";
import { storeFrontendRebind } from "../../store/sessions/rebind.ts";
import {
  conversationId,
  fail,
  located,
  parseOptions,
  required,
  Usage,
  wellFormed,
} from "../args.ts";
import { launchPorts } from "../launch/coordination.ts";
import { SPECS } from "../spec.ts";
import { storeContext } from "../store/context.ts";

const HARNESSES = ["claude", "grok", "pi", "pi-roam", "vibe"] as const;
type WakeHarness = (typeof HARNESSES)[number];

/** How soon a wake that must wait is tried again. */
const HELD_MS = 1_000;
/** How often the Pi Roam server is asked about a stopped session that it still connects. */
const RESTORED_MS = 2_000;
/**
 * How long the server may connect an archived session, twice its poll. One that is connected after that
 * runs, when the server cannot be asked.
 */
const ARCHIVED_MS = 10_000;
/** How soon after a first look the retry of a start comes. */
const START_MS = 60_000;
/** How often a Claude session is checked for an archive, which no file of the kit shows. */
const ARCHIVE_MS = 5 * 60_000;
/** How often a second client of a session looks whether the first one ended. */
const WAIT_MS = 60_000;

/** What one run leaves for the next one. */
interface State {
  /** The conversation the session was last found by. */
  readonly conversation: string;
  readonly session?: { readonly name: string; readonly joinedAt: string };
  /** The last `seq` handled for that session record. */
  readonly seen?: number;
  /**
   * The messages that the first look announced and when, until the next wake. One that comes soon can be
   * the retry of a start, which does not know that the harness connected.
   */
  readonly first?: { readonly at: number; readonly ids: readonly string[] };
}

interface Input {
  /** The Pi extension asks for `model` itself, after `/new`: the service does not send it. */
  readonly event: "open" | "change" | "close" | "model";
  readonly id: string;
  readonly state: State | null;
}

interface Request {
  readonly harness: WakeHarness;
  readonly launch: string;
  readonly from: readonly string[];
  readonly holds: readonly string[];
  readonly client: number;
}

/** What the run needs of the outside; a test replaces parts. */
export interface NextPorts {
  readonly input?: () => string;
  /** The working directory of the process that started the client, or null. */
  readonly parentDirectory?: (client: number) => string | null;
  /** Whether the Pi Roam server says that the session NAME runs, null when it does not say. */
  readonly runs?: (name: string) => boolean | null;
  /** Stops the session NAME, which the user archived, once it is idle. */
  readonly stop?: (name: string) => void;
}

interface Output {
  readonly after?: number;
  readonly notices: readonly { readonly seq: number; readonly text: string }[];
  readonly state: State;
  readonly watch: readonly string[];
}

function parse(args: string[]): Request {
  const { values } = parseOptions(SPECS["wake next"].options, args);
  const harness = wellFormed(
    "--harness",
    required(values, "harness"),
    (value) => (HARNESSES as readonly string[]).includes(value),
    HARNESSES.join(", "),
  ) as WakeHarness;
  const from = ((values.from as string[] | undefined) ?? []).map((id) =>
    conversationId("--from", id),
  );
  if (harness !== "pi" && from.length > 0) {
    throw new Usage("--from is only for pi");
  }
  return {
    client: Number(
      wellFormed("--client", required(values, "client"), (id) => /^[1-9]\d*$/u.test(id), "a PID"),
    ),
    from,
    harness,
    holds: ((values["hold-in"] as string[] | undefined) ?? []).map((path) =>
      wellFormed("--hold-in", path, isAbsolute, "an absolute path"),
    ),
    launch: conversationId("--conversation", required(values, "conversation")),
  };
}

/** The conversation that a `/clear` started or a `/resume` opened, by the input of a SessionStart hook, else null. */
function hookTarget(value: unknown): { readonly resumed: boolean; readonly to: string } | null {
  return isRecord(value) &&
    value.hook_event_name === "SessionStart" &&
    (value.source === "clear" || value.source === "resume") &&
    typeof value.session_id === "string"
    ? {
        resumed: value.source === "resume",
        to: conversationId("session_id", value.session_id),
      }
    : null;
}

/** Whether the connection of the session NAME is of the connector that the live Claude process PID started. */
function servesClaude(layout: Layout, name: string, pid: number): boolean {
  const connection = readConnection(layout, name);
  const client = typeof connection === "string" ? null : connection.client;
  const process = client === null ? null : processIdentity(client.pid);
  return process !== null && process.startTime === client?.startTime && process.parent === pid;
}

function readInput(value: unknown): Input {
  if (!isRecord(value) || typeof value.id !== "string") {
    throw new Usage("wake next reads what the wake service writes; it is not run by hand");
  }
  return value as unknown as Input;
}

function parentDirectory(client: number): string | null {
  try {
    return processDirectory(processIdentity(client)!.parent);
  } catch {
    return null;
  }
}

/** Whether `directory` is one of `holds`, which need not exist. */
function isOneOf(holds: readonly string[], directory: string): boolean {
  return holds.some((hold) => {
    try {
      return realpathSync(hold) === directory;
    } catch {
      return hold === directory;
    }
  });
}

/**
 * The messages that wait and the senders that a notice names, none when they cannot be read; null when
 * nothing waits.
 */
async function waiting(
  io: Io,
  root: string,
  session: SessionRecord,
  announced: boolean,
): Promise<{ readonly ids: readonly string[]; readonly senders: readonly string[] } | null> {
  try {
    const found = await storeWaiting(storeContext(io, root), session);
    return found.ids.length === 0 ? null : found;
  } catch {
    // Without a wake there may be no store yet.
    return announced ? { ids: [], senders: [] } : null;
  }
}

/**
 * Record who holds the session's connection. False while another live process does. The same process
 * takes over from its earlier connection, as after a restart of the service.
 */
function connected(
  layout: Layout,
  { address, conversation, name }: SessionRecord,
  id: string,
  client: FrontendProcess,
): boolean {
  const current = readConnection(layout, name);
  const known = typeof current === "string" ? undefined : current;
  const own = known?.client.pid === client.pid && known.client.startTime === client.startTime;
  // A file that holds no connection names no other client, so this one writes it again.
  if (!own && current !== "invalid" && connectionLive(layout, name) !== false) {
    return false;
  }
  if (!own || known.id !== id || known.conversation !== conversation || known.address !== address) {
    writeConnection(layout, { address, client, conversation, id, schema: 1, session: name });
  }
  return true;
}

/** The model and effort of a new conversation of a session, none when the conversations have none. */
function modelAfter(root: string, { from, launch }: Request): ModelConfig {
  const registered = readRegistry(loadLayout(root));
  return [launch, ...from].some((id) => sessionWithConversation(registered, "pi", id))
    ? configuredModel(root, "pi")
    : {};
}

/**
 * Whether `session stop` ended the Pi Roam SESSION and it did not come back. The server connects an
 * archived session for some seconds, so one that the user restored meanwhile never connects again: the
 * server tells, and the messages whose sends were refused get their wake.
 */
async function staysStopped(
  io: Io,
  root: string,
  layout: Layout,
  session: SessionRecord,
  runs: (name: string) => boolean | null,
): Promise<boolean> {
  const { address, harness, name } = session;
  const launchDir = join(layout.varDir, "launch");
  const last = harness === "pi-roam" ? lastAct(launchDir, session) : null;
  if (last?.act !== "stopped") {
    return false;
  }
  if (!(runs(name) ?? Date.now() - last.at >= ARCHIVED_MS)) {
    return true;
  }
  recordAct(launchDir, session, "started");
  await wakeWaiting(io, root, address, name);
  return false;
}

/** Wake the running sessions of ADDRESS, or SESSION alone, for messages that wait; see storeWakeWaiting. */
async function wakeWaiting(io: Io, root: string, address: string, session?: string): Promise<void> {
  try {
    if (!workspaceWakePaused(loadLayout(root))) {
      const again = session === undefined ? {} : { again: true, session };
      await storeWakeWaiting(storeContext(io, root), { address, ...again });
    }
  } catch (error) {
    io.err(`coordination-kit: ${located(io, errorMessage(error))}\n`);
  }
}

/**
 * Forget the connection ID of the session NAME. Messages for a Pi Roam session that the user archived go to
 * another session of its role, which a send before this did not wake. When it led, a stop passes the lead.
 */
async function left(
  io: Io,
  root: string,
  harness: WakeHarness,
  name: string,
  id: string,
  stop: (name: string) => void,
) {
  const layout = loadLayout(root);
  removeConnection(layout, name, id);
  const registry = readRegistry(layout);
  const session = harness === "pi-roam" ? sessionNamed(registry, name) : undefined;
  if (session !== undefined && connectionLive(layout, name) === false) {
    if (
      isLead(registry, session) &&
      sessionsAt(registry, session.address).length > 1 &&
      lastAct(join(layout.varDir, "launch"), session)?.act === "started"
    ) {
      stop(name);
    }
    await wakeWaiting(io, root, session.address);
  }
}

const stopOf = (io: Io, root: string, { stop }: NextPorts) =>
  stop ?? ((name: string) => scheduleStop(launchPorts(io, root), root, name));

async function next(
  io: Io,
  root: string,
  { client, harness, holds, launch }: Request,
  { id, state }: Input,
  ports: NextPorts,
): Promise<Output> {
  const layout = loadLayout(root);
  const registered = readRegistry(layout);
  const known = state?.conversation ?? launch;
  const session =
    harness === "claude"
      ? clearedClaudeSession(registered, claudeProjectsDir(io.env), known, true)?.session
      : sessionWithConversation(registered, harness, known);
  const { registryFile } = layout;
  if (session === undefined) {
    // A later join, or the first command after a /clear, writes the registry.
    return { notices: [], state: { conversation: known }, watch: [registryFile] };
  }
  const { conversation, joinedAt, name } = session;
  const same = state?.session?.name === name && state.session.joinedAt === joinedAt;
  if (!same && state?.session !== undefined) {
    removeConnection(layout, state.session.name, id);
  }
  const frontend = processFrontend(client);
  const base = { conversation, session: { joinedAt, name } };
  if (frontend === null || !connected(layout, session, id, frontend)) {
    // One client serves a session: this one waits for the other to end.
    return {
      after: WAIT_MS,
      notices: [],
      state: base,
      watch: [registryFile, connectionPath(layout, name)],
    };
  }
  const watch = [
    registryFile,
    wakeFilePath(layout, name),
    wakePauseFile(layout),
    ...(harness === "pi-roam" ? [actFile(join(layout.varDir, "launch"), conversation)] : []),
  ];
  const later = harness === "claude" ? { after: ARCHIVE_MS } : {};
  if (harness === "claude" && claudeArchived(io.env, layout.varDir, conversation)) {
    stopOf(io, root, ports)(name);
    return { ...later, notices: [], state: base, watch };
  }
  const seen = same ? state.seen : undefined;
  const runs = ports.runs ?? ((own) => piRoamRuns(launchPorts(io, root), root, own));
  const first = same ? state.first : undefined;
  const kept: State = {
    ...base,
    ...(seen === undefined ? {} : { seen }),
    ...(first === undefined ? {} : { first }),
  };
  if (await staysStopped(io, root, layout, session, runs)) {
    return { after: RESTORED_MS, notices: [], state: kept, watch };
  }
  const file = readWakeFile(wakeFilePath(layout, name));
  const idle = { ...later, notices: [], watch };
  // A first look asks for messages that came before it, which may have no wake file.
  const seq = typeof file === "string" ? 0 : file.seq;
  if (seen !== undefined && seq <= seen) {
    // A file that was lost counts from the start again.
    return { ...idle, state: { ...kept, seen: seq } };
  }
  const found = await waiting(io, root, session, seq > 0);
  const shown = first !== undefined && Date.now() - first.at < START_MS ? first.ids : [];
  if (found === null || (found.ids.length > 0 && found.ids.every((id) => shown.includes(id)))) {
    return { ...idle, state: { ...base, seen: seq } };
  }
  const { ids, senders } = found;
  const at = holds.length === 0 ? null : (ports.parentDirectory ?? parentDirectory)(client);
  const held = holds.length > 0 && (at === null || isOneOf(holds, at));
  const text = wakeText(command(io.entry, root, "msg list"), senders);
  const notices = held ? undefined : withWorkspaceWake(layout, () => [{ seq, text }]);
  if (notices === undefined) {
    // The end of a pause changes its file; the end of a hold or a transition changes none.
    const paused = !held && workspaceWakePaused(layout);
    return { ...(paused ? later : { after: HELD_MS }), notices: [], state: kept, watch };
  }
  const announced = seen === undefined ? { first: { at: Date.now(), ids } } : {};
  return { ...later, notices, state: { ...base, seen: seq, ...announced }, watch };
}

/** The handler, with `ports` in place of the real process and input in a test. */
export const wakeNextWith =
  (ports: NextPorts = {}): Handler =>
  async (io, root, args) => {
    try {
      const request = parse(args);
      const value: unknown = JSON.parse((ports.input ?? (() => readFileSync(0, "utf8")))());
      const target = request.harness === "claude" ? hookTarget(value) : null;
      if (target !== null) {
        const context = storeContext(io, root);
        const own = (name: string) => servesClaude(context.layout, name, request.client);
        moveClearedSession(
          context,
          { from: request.launch, to: target.to },
          target.resumed ? own : undefined,
        );
        return EXIT_OK;
      }
      const input = readInput(value);
      if (input.event === "close") {
        // The file of an ended connector shows that its Claude session stopped. Pi, the Pi Roam server, the
        // companion of Grok and the relay of Vibe live on after a session that they leave.
        if (request.harness !== "claude" && input.state?.session !== undefined) {
          const { name } = input.state.session;
          await left(io, root, request.harness, name, input.id, stopOf(io, root, ports));
        }
        io.out(`${JSON.stringify({ notices: [], state: input.state, watch: [] })}\n`);
        return EXIT_OK;
      }
      if (input.event === "model") {
        io.out(`${JSON.stringify(modelAfter(root, request))}\n`);
        return EXIT_OK;
      }
      const frontend = processFrontend(request.client);
      if (input.event === "open" && request.from.length > 0 && frontend !== null) {
        try {
          const { from, launch: to } = request;
          const move = () =>
            storeFrontendRebind(storeContext(io, root), { from, frontend, to, version: VERSION });
          // One that a session left had its instructions.
          const registered = () =>
            readRegistry(loadLayout(root)).sessions.some(
              ({ clearedFrom, conversation, harness }) =>
                harness === "pi" && (conversation === to || clearedFrom?.includes(to) === true),
            );
          await followCleared(launchPorts(io, root), root, to, registered, move);
        } catch (error) {
          // Without the move the session stays on its earlier conversation, and this client waits for
          // a join of its own. A start sends instructions that could not be sent.
          io.err(`coordination-kit: ${located(io, errorMessage(error))}\n`);
        }
      }
      io.out(`${JSON.stringify(await next(io, root, request, input, ports))}\n`);
      return EXIT_OK;
    } catch (error) {
      return fail(io, error, "wake next");
    }
  };

export const wakeNext = wakeNextWith();
