// The wake relay: while the server is live it reads `crew list` from the Coordination Kit root
// every few seconds, keeps one `harness wakes --harness pi-roam` child per pi-roam session there,
// and puts each wake in front of the session. The package lies in ROOT/node_modules, so the
// plugin's folder gives both the CLI and the root; the children end with their closed input, also
// when the server is killed.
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
} from "@earendil-works/pi-roam/v1";
import { pluginFile } from "@earendil-works/chord/plugins";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";

import { coordinationKitPlugin } from "./plugin.ts";

const POLL_MS = 5_000;
const SEND_TRIES = 5;

/**
 * This package's folder. Pi Roam uses the plugin's folder in place and gives no import.meta.url: the
 * package is two folders up from this plugin's manifest.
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

/** The conversations of the root's pi-roam sessions, or null when `crew list` fails. */
function piRoamSessions(cli: string, root: string, ctx: Context): Promise<Set<string> | null> {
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
            crews: { sessions: { harness: string; conversation: string }[] }[];
          };
          done(
            new Set(
              list.crews.flatMap((crew) =>
                crew.sessions
                  .filter(({ harness }) => harness === "pi-roam")
                  .map(({ conversation }) => conversation),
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
      /** Put the wake `seq` in front of `session`; the request ID makes a repeat place it once. */
      const deliver = async (session: string, seq: number, text: string) => {
        for (let tries = 1; ; tries++) {
          try {
            await runtime.value.host.root(
              async (server) =>
                (await server.get(SessionControl, { session: session as SessionId })).send(
                  {
                    author: {
                      kind: "plugin",
                      name: "Coordination Kit",
                      plugin: coordinationKitPlugin.name,
                    },
                    requestId: `${session}:${seq}`,
                    text,
                    whenBusy: "followUp",
                  },
                  server,
                ),
              ctx,
            );
            return;
          } catch (error) {
            if (ctx.abortSignal?.aborted === true) {
              return;
            }
            if (tries >= SEND_TRIES) {
              reportError(
                `andornaut.coordination-kit: a wake did not reach session ${session}`,
                error,
                ctx,
              );
              return;
            }
            await sleep(1_000 * tries, ctx);
          }
        }
      };
      const start = (session: string): ChildProcess => {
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
            void deliver(session, wake.seq as number, wake.text);
          }
        });
        return child;
      };
      const relays = new Map<string, ChildProcess>();
      try {
        for (;;) {
          // One `crew list` at a time: the next starts after this one ended.

          const sessions = await piRoamSessions(cli, root, ctx);
          if (sessions !== null) {
            for (const [session, child] of relays) {
              if (!sessions.has(session) || child.exitCode !== null || child.signalCode !== null) {
                child.stdin?.end();
                relays.delete(session);
              }
            }
            for (const session of sessions) {
              if (!relays.has(session)) {
                relays.set(session, start(session));
              }
            }
          }

          await sleep(POLL_MS, ctx);
        }
      } finally {
        for (const child of relays.values()) {
          child.stdin?.end();
        }
      }
    });
  });
}
