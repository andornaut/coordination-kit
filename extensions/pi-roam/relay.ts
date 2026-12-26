// The wake relay: while the server is live it finds, every few seconds, each session's confirmed
// Coordination Kit root from valid metadata, then reads `session list` of one root after another. It
// keeps one `wake stream --harness pi-roam` child per session there that this server has and that is
// not archived, and puts each wake in front of the session. The children end with their closed input,
// also when the server is killed.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

import { pluginFile } from "@earendil-works/chord/plugins";
import {
  awaitWithContext,
  type Context,
  contribute,
  type Reference,
  type RefState,
  reportError,
  type SessionId,
  sleep,
  type ThingId,
  withCancel,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";

import { readCoordinationRoot, sameCoordinationRootModel } from "./contract.ts";
import {
  type CurrentWatch,
  CurrentWatchTimeoutError,
  readCompleteList,
  withCurrentValue,
  withCurrentWatch,
  withLiveReference,
} from "./currentWatch.ts";
import { coordinationKitPlugin } from "./plugin.ts";
import { CALLER_VARIABLES, rootCli } from "./root.ts";
import { Agents, liveRows } from "./socket.ts";

const POLL_MS = 5_000;
const SEND_TRIES = 5;
/** How long one try to place a wake may take. */
const SEND_MS = 30_000;
/** The first delay after a wake did not reach its session, or a root's `session list` failed. */
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
/** One bounded confirmation of one session, including acquisition and eligibility. */
const CONFIRM_MS = 10_000;

type Host = ServerRuntime["host"];
/** The exact facet host accepted by contribute, with its principal and capabilities. */
type RelayFacetHost = Parameters<typeof contribute>[0];
/** What failed: how often in a row, and when to try it again. */
interface Failure {
  readonly count: number;
  readonly until: number;
}

/** The failure after LAST, with a delay that doubles with each one in a row. */
function failAgain(last: Failure | undefined): Failure {
  const count = (last?.count ?? 0) + 1;
  return { count, until: Date.now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (count - 1)) };
}

/**
 * This package's folder. Pi Roam uses the plugin's folder in place and gives no import.meta.url:
 * the package is two folders up from this plugin's manifest.
 */
const packageFolder = (): string => resolve(dirname(pluginFile("plugin.json")), "..", "..");

/**
 * The environment of one CLI child: the confirmed ROOT, never an ambient root or caller. A wake
 * stream also gets its session's identity for the CLI children it may start. Exported only as an
 * internal test seam.
 */
export const relayChildEnv = (root: string, session?: string): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.COORDINATION_KIT_ROOT;
  for (const name of CALLER_VARIABLES) {
    delete env[name];
  }
  env.COORDINATION_KIT_ROOT = root;
  if (session !== undefined) {
    env.PI_ROAM_SESSION_ID = session;
  }
  return env;
};

function parsePiRoamSessions(stdout: string): Map<string, string> {
  const list = JSON.parse(stdout) as {
    roles: {
      sessions: { conversation: string; harness: string; joinedAt: string; name: string }[];
    }[];
  };
  return new Map(
    list.roles.flatMap((role) =>
      role.sessions
        .filter(({ harness }) => harness === "pi-roam")
        .map(({ conversation, joinedAt, name }) => [conversation, `${name} ${joinedAt}`]),
    ),
  );
}

/**
 * The root's pi-roam sessions by conversation, each with its name and join time, which change when
 * it is renamed or leaves and joins again. It fails when `session list` does.
 */
function piRoamSessions(cli: string, root: string, ctx: Context): Promise<Map<string, string>> {
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      [cli, "--root", root, "session", "list", "--format", "json"],
      { cwd: root, env: relayChildEnv(root), signal: ctx.abortSignal, timeout: 30_000 },
      (error, stdout) => {
        if (error !== null) {
          fail(error);
          return;
        }
        try {
          done(parsePiRoamSessions(stdout));
        } catch (invalid) {
          fail(invalid);
        }
      },
    );
  });
}

/** The relays of the sessions of ROOT that this server has. */
function relayRoot(root: string, pkg: string, host: Host, ctx: Context) {
  /**
   * One relay per session: its child, the session's name and join time it serves, and its start
   * in milliseconds, which makes each relay's request IDs its own.
   */
  const relays = new Map<
    string,
    { readonly child: ChildProcess; readonly identity: string; readonly started: number }
  >();
  /** Per session whose wake failed: how often in a row, and when to start a relay again. */
  const failed = new Map<string, Failure>();
  /** Set while `session list` fails. */
  let unlisted: Failure | undefined;
  /** End the relay of `session`; the next poll starts one again if it is still eligible. */
  const end = (session: string) => {
    relays.get(session)?.child.stdin?.end();
    relays.delete(session);
  };
  /**
   * Put the wake `seq` in front of `session`. The request ID, `SESSION:SEQ:START`, places a
   * retry once, and a wake that a new relay announces again while its messages wait once more.
   * After the last failed try the relay ends, so a later one announces the wake again, not
   * before a delay that doubles with each failure in a row.
   */
  const deliver = async (
    child: ChildProcess,
    started: number,
    session: string,
    seq: number,
    text: string,
  ) => {
    for (let tries = 1; ; tries++) {
      try {
        const sent = host.root(
          async (server) =>
            (await server.get(SessionControl, { session: session as SessionId })).send(
              {
                author: {
                  kind: "plugin",
                  name: "Coordination Kit",
                  plugin: coordinationKitPlugin.name,
                },
                requestId: `${session}:${seq}:${started}`,
                text,
                whenBusy: "steer",
              },
              server,
            ),
          ctx,
        );
        // A send that waits on a worker that does not come counts as failed; a retry with the
        // same request ID places the wake once if the first goes through after all.
        let timer: NodeJS.Timeout | undefined;
        try {
          // Each send finishes before a retry reuses its request ID.
          // eslint-disable-next-line no-await-in-loop
          await Promise.race([
            sent,
            new Promise<never>((_, fail) => {
              timer = setTimeout(() => fail(new Error(`no answer in ${SEND_MS} ms`)), SEND_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        // A relay that ended meanwhile may have left a newer backoff.
        if (relays.get(session)?.child === child) {
          failed.delete(session);
        }
        return;
      } catch (error) {
        if (ctx.abortSignal?.aborted === true || relays.get(session)?.child !== child) {
          return;
        }
        if (tries >= SEND_TRIES) {
          reportError(
            `andornaut.coordination-kit: a wake did not reach session ${session}`,
            error,
            ctx,
          );
          failed.set(session, failAgain(failed.get(session)));
          end(session);
          return;
        }
        // Backoff keeps delivery attempts serial.
        // eslint-disable-next-line no-await-in-loop
        await sleep(1_000 * tries, ctx);
      }
    }
  };
  const start = (session: string, identity: string) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [
        rootCli(root, pkg),
        "--root",
        root,
        "wake",
        "stream",
        "--harness",
        "pi-roam",
        "--conversation",
        session,
      ],
      { cwd: root, env: relayChildEnv(root, session), stdio: ["pipe", "pipe", "ignore"] },
    );
    child.on("error", () => undefined);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let wake: { seq?: unknown; text?: unknown };
      try {
        wake = JSON.parse(line) as typeof wake;
      } catch {
        return;
      }
      if (Number.isSafeInteger(wake.seq) && typeof wake.text === "string") {
        // An abort ends a delivery that waits between tries.
        deliver(child, started, session, wake.seq as number, wake.text).catch(() => undefined);
      }
    });
    relays.set(session, { child, identity, started });
  };
  /** Start and end relays for the sessions LIVE and ELIGIBLE of this server that ROOT has. */
  const poll = async (live: ReadonlySet<string>, eligible: ReadonlySet<string>) => {
    for (const session of relays.keys()) {
      if (!live.has(session) || !eligible.has(session)) {
        end(session);
      }
    }
    for (const session of failed.keys()) {
      if (!live.has(session) || !eligible.has(session)) {
        failed.delete(session);
      }
    }
    if (eligible.size === 0 || (unlisted?.until ?? 0) > Date.now()) {
      return;
    }
    let registered: Map<string, string>;
    try {
      registered = await piRoamSessions(rootCli(root, pkg), root, ctx);
      // Only the single sequential poll accesses unlisted across this await.
      // eslint-disable-next-line require-atomic-updates
      unlisted = undefined;
    } catch (error) {
      if (unlisted === undefined && ctx.abortSignal?.aborted !== true) {
        reportError(
          `andornaut.coordination-kit: no new wake relay for ${root}: session list fails`,
          error,
          ctx,
        );
      }
      unlisted = failAgain(unlisted);
      return;
    }
    for (const [session, { child, identity }] of relays) {
      // A rename, or a removal and a join between two polls, gets a new relay: the old one would
      // announce the new wake file's seq 1 with a request ID it may have used.
      if (
        registered.get(session) !== identity ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        end(session);
      }
    }
    for (const [session, identity] of registered) {
      if (
        live.has(session) &&
        eligible.has(session) &&
        !relays.has(session) &&
        (failed.get(session)?.until ?? 0) <= Date.now()
      ) {
        start(session, identity);
      }
    }
  };
  return {
    close: () => [...relays.keys()].forEach(end),
    poll,
    /** The sessions with a relay or wake backoff assigned to ROOT. */
    sessions: () => [...relays.keys(), ...failed.keys()],
  };
}

/** The last reported root failure of each session, by a stable error key. */
type SessionFailures = Map<string, string>;

/** A key that ignores a new error object but distinguishes a different failure. */
function failureKey(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const code = (error as NodeJS.ErrnoException).code;
  return `${error.name}:${code ?? ""}:${error.message}`;
}

/** Keep the original AgentKind failure visible rather than only its reference wrapper. */
function actualFailure(error: unknown): unknown {
  if (
    error instanceof Error &&
    error.cause instanceof Error &&
    error.message.includes("reference state is not live")
  ) {
    return error.cause;
  }
  return error;
}

type AgentReference = Reference<typeof AgentKind.contract>;

/** Bound acquisition, validation and eligibility as one cancellable session operation. */
async function withConfirmation<R>(
  ctx: Context,
  timeoutMs: number,
  use: (operationContext: Context) => Promise<R>,
): Promise<R> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`session confirmation needs a finite positive timeoutMs`);
  }
  const scope = withCancel(ctx);
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      const error = new CurrentWatchTimeoutError(
        "AgentKind/SessionSettings confirmation",
        timeoutMs,
        "session confirmation",
      );
      scope.cancel(error);
      fail(error);
    }, timeoutMs);
  });
  try {
    // Cancellation settles this waiter. Underlying opens and host calls may continue.
    return await awaitWithContext(Promise.race([use(scope.context), expired]), scope.context);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    scope.cancel(new Error("AgentKind/SessionSettings confirmation stopped"));
  }
}

/** Read a non-null main key through one current watch, bounded by the outer confirmation. */
async function readMain(
  agent: AgentReference,
  ctx: Context,
  timeoutMs: number,
  live: CurrentWatch<RefState>,
): Promise<string> {
  const label = "AgentKind main conversation";
  live.assertCurrent();
  // The outer confirmation retains the remaining effective deadline during this acquisition.
  const main = await withCurrentValue(
    (child) => agent.main.watch(child),
    ctx,
    { label, timeoutMs },
    (value) => value !== null,
  );
  live.assertCurrent();
  if (main === null) {
    throw new Error(`${label} returned no current value`);
  }
  return main;
}

/**
 * Compare the main model AgentKind wants with the worker-reported model. Every member and list is
 * captured through the shared current-watch foundation, with row validation inside its watch.
 */
async function confirmSessionModel(
  agent: AgentReference,
  ctx: Context,
  timeoutMs: number,
  live: CurrentWatch<RefState>,
): Promise<void> {
  const main = await readMain(agent, ctx, timeoutMs, live);
  await readCompleteList(
    (child) => agent.settings.watch(child),
    ctx,
    { label: "AgentKind settings", timeoutMs },
    async (settingsRows, settingsContext) =>
      readCompleteList(
        (child) => agent.conversations.watch(child),
        settingsContext,
        { label: "AgentKind conversations", timeoutMs },
        async (conversationRows, conversationContext) =>
          withCurrentWatch(
            (child) => agent.model.watch(child),
            conversationContext,
            { label: "AgentKind model", timeoutMs },
            async (model) => {
              live.assertCurrent();
              model.assertCurrent();
              const own = settingsRows.find(({ conversation }) => conversation === main);
              const reported = conversationRows.find(({ conversation }) => conversation === main);
              if (reported === undefined) {
                throw new Error("AgentKind/SessionSettings model is not ready");
              }
              // A null or absent own choice inherits the current session default.
              const expected = own?.model ?? model.value;
              if (expected === null || reported.model === null) {
                throw new Error("AgentKind/SessionSettings models must be non-null");
              }
              if (!sameCoordinationRootModel(expected, reported.model)) {
                throw new Error("AgentKind/SessionSettings models differ");
              }
              live.assertCurrent();
              model.assertCurrent();
            },
          ),
      ),
  );
  live.assertCurrent();
}

/**
 * The live sessions of this server and their metadata-confirmed roots. Every row is read again,
 * including one in KNOWN, so metadata changes apply. KNOWN remains only for the internal test seam.
 * Each session's failures are isolated and identical continuous ones are reported once.
 */
export const findSessions = async (
  _known: ReadonlySet<string>,
  host: Host,
  ctx: Context,
  failures: SessionFailures = new Map(),
  timeoutMs = CONFIRM_MS,
) => {
  const rows = await withConfirmation(ctx, timeoutMs, (operationContext) =>
    host.root((listServer) => liveRows(Agents, listServer), operationContext),
  );
  const live = new Set<string>(rows.map(({ parent }) => parent));
  for (const session of failures.keys()) {
    if (!live.has(session)) {
      failures.delete(session);
    }
  }
  const roots = new Map<string, string[]>();
  for (const { parent, row } of rows) {
    const params = { thing: row as ThingId, workspace: parent as WorkspaceId };
    let rollback: (() => void) | undefined;
    try {
      // Session confirmation and root insertion stay serial and isolated.
      // eslint-disable-next-line no-await-in-loop
      const outcome = await withConfirmation(ctx, timeoutMs, (operationContext) =>
        host.root(async (sessionServer) => {
          const agent = await sessionServer.get(AgentKind.contract, params as never);
          return withLiveReference(
            agent.state,
            operationContext,
            { label: `session ${parent} AgentKind`, timeoutMs },
            async (liveReference, liveContext) => {
              const metadata = await readCoordinationRoot(
                sessionServer,
                parent as WorkspaceId,
                timeoutMs,
              );
              liveReference.assertCurrent();
              if (metadata === undefined) {
                // An older reader's empty filtered result is not metadata and starts no relay.
                throw new Error("Coordination Kit root metadata is absent");
              }
              if (metadata.model !== null) {
                return withCurrentWatch(
                  (child) => agent.model.watch(child),
                  liveContext,
                  { label: "AgentKind desired model", timeoutMs },
                  async (desired) => {
                    liveReference.assertCurrent();
                    desired.assertCurrent();
                    if (
                      desired.value !== null &&
                      !sameCoordinationRootModel(metadata.model, desired.value)
                    ) {
                      throw new Error("Coordination Kit root model does not match AgentKind");
                    }
                    liveReference.assertCurrent();
                    desired.assertCurrent();
                    // Null or matching desired models are still pending and get no relay.
                    return "pending" as const;
                  },
                );
              }
              await confirmSessionModel(agent, liveContext, timeoutMs, liveReference);
              const root = metadata.workspaceRoot;
              const hadPrevious = roots.has(root);
              const previous = roots.get(root);
              liveContext.abortSignal?.throwIfAborted();
              liveReference.assertCurrent();
              rollback = () => {
                if (hadPrevious) {
                  roots.set(root, previous ?? []);
                } else {
                  roots.delete(root);
                }
              };
              roots.set(root, [...(previous ?? []), parent]);
              // Eligibility is current only while its reference and confirmation remain current.
              liveReference.assertCurrent();
              return "eligible" as const;
            },
          );
        }, operationContext),
      );
      rollback = undefined;
      failures.delete(parent);
      if (outcome === "pending") {
        continue;
      }
    } catch (error) {
      // A late cleanup or deadline failure must not leave eligible rows behind.
      rollback?.();
      rollback = undefined;
      const failure = actualFailure(error);
      const key = failureKey(failure);
      if (failures.get(parent) !== key) {
        failures.set(parent, key);
        if (ctx.abortSignal?.aborted !== true) {
          reportError(
            `andornaut.coordination-kit: no new wake relay for session ${parent}: root resolution fails`,
            failure,
            ctx,
          );
        }
      }
    }
  }
  return { live, roots };
};

/** Relay the wakes of the sessions of every root while the server is live. */
export function serveRelay(host: RelayFacetHost): void {
  const pkg = packageFolder();
  contribute(host, coordinationKitPlugin.id("relay"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx) => {
      const relays = new Map<string, ReturnType<typeof relayRoot>>();
      const failures: SessionFailures = new Map();
      let failing = false;
      try {
        for (;;) {
          try {
            const known = new Set([...relays.values()].flatMap((relay) => relay.sessions()));
            // Discovery finishes before the next poll starts.
            // eslint-disable-next-line no-await-in-loop
            const { live, roots } = await findSessions(known, runtime.value.host, ctx, failures);
            for (const root of roots.keys()) {
              if (!relays.has(root)) {
                relays.set(root, relayRoot(root, pkg, runtime.value.host, ctx));
              }
            }
            // One `session list` at a time: the next starts after this one ended.
            for (const [root, relay] of relays) {
              const eligible = new Set(
                (roots.get(root) ?? []).filter((session) => live.has(session)),
              );
              // Root polls and their session lists remain serial.
              // eslint-disable-next-line no-await-in-loop
              await relay.poll(live, eligible);
              if (eligible.size === 0 && relay.sessions().length === 0) {
                relay.close();
                relays.delete(root);
              }
            }
            failing = false;
          } catch (error) {
            if (!failing && ctx.abortSignal?.aborted !== true) {
              reportError("andornaut.coordination-kit: the sessions cannot be read", error, ctx);
            }
            failing = true;
          }
          // Polling waits between completed passes.
          // eslint-disable-next-line no-await-in-loop
          await sleep(POLL_MS, ctx);
        }
      } finally {
        for (const relay of relays.values()) {
          relay.close();
        }
      }
    });
  });
}
