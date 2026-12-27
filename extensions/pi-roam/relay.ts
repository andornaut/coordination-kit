// The wake relay: while the server is live it finds, every few seconds, the Coordination Kit root of
// each of its sessions from the session's folder, reads `session list` of one root after another,
// keeps one `wake stream --harness pi-roam` child per session there that this server has and that
// is not archived, and puts each wake in front of the session. The children end with their closed
// input, also when the server is killed.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

import { pluginFile } from "@earendil-works/chord/plugins";
import {
  type Context,
  contribute,
  reportError,
  type SessionId,
  sleep,
  type ThingId,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";

import { coordinationKitPlugin } from "./plugin.ts";
import { hasSession, isRoot, rootCli, workspaceRoot } from "./root.ts";
import { Agents, liveRows } from "./socket.ts";

const POLL_MS = 5_000;
const SEND_TRIES = 5;
/** How long one try to place a wake may take. */
const SEND_MS = 30_000;
/** The first delay after a wake did not reach its session, or a root's `session list` failed. */
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

type Host = ServerRuntime["host"];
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

/** The last reported root lookup failure of each session, by a stable error key. */
type SessionFailures = Map<string, string>;

/** A key that ignores a new error object but distinguishes a different failure. */
function failureKey(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const code = (error as NodeJS.ErrnoException).code;
  return `${error.name}:${code ?? ""}:${error.message}`;
}

/**
 * This package's folder. Pi Roam uses the plugin's folder in place and gives no import.meta.url:
 * the package is two folders up from this plugin's manifest.
 */
const packageFolder = (): string => resolve(dirname(pluginFile("plugin.json")), "..", "..");

/**
 * The root's pi-roam sessions by conversation, each with its name and join time, which change when
 * it is renamed or leaves and joins again. It fails when `session list` does.
 */
function piRoamSessions(cli: string, root: string, ctx: Context): Promise<Map<string, string>> {
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      [cli, "--root", root, "session", "list", "--format", "json"],
      { cwd: root, signal: ctx.abortSignal, timeout: 30_000 },
      (error, stdout) => {
        if (error !== null) {
          fail(error);
          return;
        }
        try {
          const list = JSON.parse(stdout) as {
            roles: {
              sessions: { conversation: string; harness: string; joinedAt: string; name: string }[];
            }[];
          };
          done(
            new Map(
              list.roles.flatMap((role) =>
                role.sessions
                  .filter(({ harness }) => harness === "pi-roam")
                  .map(({ conversation, joinedAt, name }) => [conversation, `${name} ${joinedAt}`]),
              ),
            ),
          );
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
  /** End the relay of `session`; the next poll starts one again unless the session is gone. */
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
      { cwd: root, stdio: ["pipe", "pipe", "ignore"] },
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
  /** Start and end relays for the sessions LIVE of this server that ROOT has. */
  const poll = async (live: ReadonlySet<string>) => {
    for (const session of relays.keys()) {
      if (!live.has(session)) {
        end(session);
      }
    }
    for (const session of failed.keys()) {
      if (!live.has(session)) {
        failed.delete(session);
      }
    }
    if ((unlisted?.until ?? 0) > Date.now()) {
      return;
    }
    let registered: Map<string, string>;
    try {
      registered = await piRoamSessions(rootCli(root, pkg), root, ctx);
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
    /** The sessions known to belong to ROOT, wherever their folder is now. */
    sessions: () => [...relays.keys(), ...failed.keys()],
  };
}

/**
 * The sessions of this server that are not archived, and by the root of their folder those that are
 * not in KNOWN. A folder on another machine has none. A root lookup failure is reported once per
 * continuous failure and skipped. Exported only as an internal test seam.
 */
export const findSessions = (
  known: ReadonlySet<string>,
  host: Host,
  ctx: Context,
  failures: SessionFailures = new Map(),
) =>
  host.root(async (server) => {
    const rows = await liveRows(Agents, server);
    const machine = (await server.get(OneThing, { kind: ThisDevice.name })).thing.value;
    const roots = new Map<string, string[]>();
    for (const { parent, row } of rows) {
      if (known.has(parent)) {
        failures.delete(parent);
        continue;
      }
      const params = { thing: row as ThingId, workspace: parent as WorkspaceId };
      let location;
      try {
        location = (await server.get(AgentKind.contract, params as never)).location.value;
      } catch {
        // Removed since the list; the next poll looks again.
        continue;
      }
      let root: string | null = null;
      if (location?.machine === machine) {
        try {
          root = workspaceRoot(location.folder);
        } catch (error) {
          const key = failureKey(error);
          if (failures.get(parent) !== key && ctx.abortSignal?.aborted !== true) {
            reportError(
              `andornaut.coordination-kit: no new wake relay for session ${parent}: root lookup fails`,
              error,
              ctx,
            );
          }
          failures.set(parent, key);
          continue;
        }
      }
      failures.delete(parent);
      if (root !== null) {
        roots.set(root, [...(roots.get(root) ?? []), parent]);
      }
    }
    const live = new Set<string>(rows.map(({ parent }) => parent));
    for (const session of failures.keys()) {
      if (!live.has(session)) {
        failures.delete(session);
      }
    }
    return { live, roots };
  }, ctx);

/** Relay the wakes of the sessions of every root while the server is live. */
export function serveRelay(host: Parameters<typeof contribute>[0]): void {
  const pkg = packageFolder();
  contribute(host, coordinationKitPlugin.id("relay"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx) => {
      const relays = new Map<string, ReturnType<typeof relayRoot>>();
      const rootFailures: SessionFailures = new Map();
      let failing = false;
      try {
        for (;;) {
          try {
            const known = new Set([...relays.values()].flatMap((relay) => relay.sessions()));
            const { live, roots } = await findSessions(
              known,
              runtime.value.host,
              ctx,
              rootFailures,
            );
            for (const [root, relay] of relays) {
              const sessions = [...relay.sessions(), ...(roots.get(root) ?? [])];
              if (!isRoot(root) || !hasSession(root, sessions)) {
                relay.close();
                relays.delete(root);
              }
            }
            for (const [root, sessions] of roots) {
              if (!relays.has(root) && hasSession(root, sessions)) {
                relays.set(root, relayRoot(root, pkg, runtime.value.host, ctx));
              }
            }
            // One `session list` at a time: the next starts after this one ended.
            for (const relay of relays.values()) {
              await relay.poll(live);
            }
            failing = false;
          } catch (error) {
            if (!failing && ctx.abortSignal?.aborted !== true) {
              reportError("andornaut.coordination-kit: the sessions cannot be read", error, ctx);
            }
            failing = true;
          }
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
