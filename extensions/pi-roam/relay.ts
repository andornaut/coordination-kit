// The wake relay: while the server is live it reads `crew list` from the Coordination Kit root
// every few seconds, keeps one `harness wakes --harness pi-roam` child per pi-roam session there
// that exists on this server and is not archived, and puts each wake in front of the session. The
// package lies in ROOT/node_modules, so the plugin's folder gives both the CLI and the root; the
// children end with their closed input, also when the server is killed.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

import {
  type Context,
  contribute,
  type FacetHost,
  type PiRoamPrincipal,
  reportError,
  type SessionId,
  sleep,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { pluginFile } from "@earendil-works/chord/plugins";
import { ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";

import { coordinationKitPlugin } from "./plugin.ts";

const POLL_MS = 5_000;
const SEND_TRIES = 5;
/** How long one try to place a wake may take. */
const SEND_MS = 30_000;
/** The first delay before a relay starts again after a wake did not reach its session. */
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * This package's folder. Pi Roam uses the plugin's folder in place and gives no import.meta.url:
 * the package is two folders up from this plugin's manifest.
 */
export const packageFolder = (): string => resolve(dirname(pluginFile("plugin.json")), "..", "..");

/** The root that holds the package's node_modules, when it has a configuration; else null. */
export function rootOf(pkg: string): string | null {
  const modules = resolve(pkg, "..", "..");
  const root = dirname(modules);
  return basename(modules) === "node_modules" && existsSync(join(root, "coordination-kit.json"))
    ? root
    : null;
}

/**
 * The root's pi-roam sessions by conversation, each with its name and join time, which change when
 * it is renamed or leaves and joins again; null when `crew list` fails.
 */
function piRoamSessions(
  cli: string,
  root: string,
  ctx: Context,
): Promise<Map<string, string> | null> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [cli, "--root", root, "crew", "list"],
      { cwd: root, signal: ctx.abortSignal, timeout: 30_000 },
      (error, stdout) => {
        if (error !== null) {
          done(null);
          return;
        }
        try {
          const list = JSON.parse(stdout) as {
            crews: {
              sessions: { conversation: string; harness: string; joinedAt: string; name: string }[];
            }[];
          };
          done(
            new Map(
              list.crews.flatMap((crew) =>
                crew.sessions
                  .filter(({ harness }) => harness === "pi-roam")
                  .map(({ conversation, joinedAt, name }) => [conversation, `${name} ${joinedAt}`]),
              ),
            ),
          );
        } catch {
          done(null);
        }
      },
    );
  });
}

/** Relay the wakes of the root's pi-roam sessions while the server is live. */
export function serveRelay(host: FacetHost<PiRoamPrincipal>): void {
  const pkg = packageFolder();
  const cli = join(pkg, "dist", "cli.js");
  contribute(host, coordinationKitPlugin.id("relay"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx) => {
      const root = rootOf(pkg);
      if (root === null) {
        reportError(
          "andornaut.coordination-kit: the plugin lies in no Coordination Kit root's node_modules, so no wake is relayed",
          new Error(`no coordination-kit.json beside the node_modules that holds ${pkg}`),
          ctx,
        );
        return;
      }
      /** Those of `sessions` that exist here and are not archived; null when unknown. */
      const present = async (sessions: Iterable<string>): Promise<Set<string> | null> => {
        const ids = [...sessions];
        if (ids.length === 0) {
          return new Set();
        }
        try {
          const rows = await runtime.value.host.root(
            async (server) =>
              (await server.get(Things, {})).archivedOf(
                { workspaces: ids as WorkspaceId[] },
                server,
              ),
            ctx,
          );
          return new Set(
            rows.filter(({ archived }) => !archived).map(({ workspace }) => workspace),
          );
        } catch {
          return null;
        }
      };
      /**
       * One relay per session: its child, the session's name and join time it serves, and its start
       * in milliseconds, which makes each relay's request IDs its own.
       */
      const relays = new Map<
        string,
        { readonly child: ChildProcess; readonly identity: string; readonly started: number }
      >();
      /** Per session whose wake failed: how often in a row, and when to start a relay again. */
      const failed = new Map<string, { readonly count: number; readonly until: number }>();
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
            const sent = runtime.value.host.root(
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
                    whenBusy: "followUp",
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
              const count = (failed.get(session)?.count ?? 0) + 1;
              const delay = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (count - 1));
              failed.set(session, { count, until: Date.now() + delay });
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
            cli,
            "--root",
            root,
            "harness",
            "wakes",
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
      try {
        for (;;) {
          // One `crew list` at a time: the next starts after this one ended.
          const registered = await piRoamSessions(cli, root, ctx);
          // Only a session that exists and is not archived runs; an idle worker does not matter.
          const sessions = registered === null ? null : await present(registered.keys());
          if (registered !== null && sessions !== null) {
            for (const [session, { child, identity }] of relays) {
              // A rename, or a leave and a join between two polls, gets a new relay: the old one
              // would announce the new wake file's seq 1 with a request ID it may have used.
              if (
                !sessions.has(session) ||
                registered.get(session) !== identity ||
                child.exitCode !== null ||
                child.signalCode !== null
              ) {
                end(session);
              }
            }
            for (const session of failed.keys()) {
              if (!sessions.has(session)) {
                failed.delete(session);
              }
            }
            for (const session of sessions) {
              if (!relays.has(session) && (failed.get(session)?.until ?? 0) <= Date.now()) {
                start(session, registered.get(session)!);
              }
            }
          }
          await sleep(POLL_MS, ctx);
        }
      } finally {
        for (const session of [...relays.keys()]) {
          end(session);
        }
      }
    });
  });
}
