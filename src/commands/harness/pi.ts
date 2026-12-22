// `harness wakes` and `harness extension`, for the harnesses whose own code relays wakes: the Pi
// extension and the Pi Roam plugin, which the package ships, start `harness wakes` for their
// session and pass each line it prints to the session.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { processCwd, processIdentity } from "../../adapters/shared/process.ts";
import { wakeText } from "../../adapters/shared/wakeFile.ts";
import type { Frontend } from "../../adapters/shared/wakeServer.ts";
import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { withWorkspaceWake } from "../../core/configuration/workspaceWake.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import { sessionWithConversation } from "../../registry/crews.ts";
import { storeFrontendRebind } from "../../store/sessions/service.ts";
import { StoreError } from "../../store/types.ts";
import {
  duration,
  errorMessage,
  fail,
  parseOptions,
  required,
  text,
  Usage,
  usage,
} from "../args.ts";
import { SPECS } from "../spec.ts";
import { storeContext } from "../store/context.ts";
import { type SessionWatch, watchSession, writeStdoutLine } from "./watch.ts";

/** The harnesses whose sessions relay wakes through `harness wakes`. */
export const RELAY_HARNESSES = ["pi", "pi-roam"] as const;
type RelayHarness = (typeof RELAY_HARNESSES)[number];

/** What each harness loads, relative to the package root. */
const EXTENSIONS: Readonly<Record<RelayHarness, string>> = {
  pi: "extensions/pi.ts",
  "pi-roam": "extensions/pi-roam",
};

const DEFAULT_POLL_SECONDS = 2;

function relayHarness(value: string): RelayHarness {
  if (!(RELAY_HARNESSES as readonly string[]).includes(value)) {
    throw new Usage(`HARNESS must be ${RELAY_HARNESSES.join(" or ")}`);
  }
  return value as RelayHarness;
}

/** `harness extension HARNESS`: the absolute path of the file or folder the harness loads. */
export function harnessExtension(io: Io, _root: string, args: string[]): number {
  const spec = SPECS["harness extension"];
  try {
    const { positionals } = parseOptions(spec.options, args, 1);
    if (positionals.length !== 1) {
      throw new Usage("harness extension needs HARNESS");
    }
    const harness = relayHarness(positionals[0]!);
    const path =
      io.entry === undefined ? null : resolve(dirname(io.entry), "..", EXTENSIONS[harness]);
    if (path === null || !existsSync(path)) {
      throw new StoreError("extension-unavailable");
    }
    io.out(`${path}\n`);
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, (error) => usage(io, "harness extension", spec.options, error));
  }
}

interface WakesOptions {
  /** The relay's input, whose end ends the server; defaults to stdin. */
  readonly input?: NodeJS.ReadableStream;
  /** Writes one line; defaults to a synchronous write to stdout. */
  readonly write?: (line: string) => void;
  /** Milliseconds since the epoch, for `startedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /** The Pi process; defaults to the parent process. */
  readonly frontendPid?: number;
}

/** The process generation and working directory of the Pi process `pid`, or null. */
function frontendOf(pid: number): Frontend | null {
  const identity = processIdentity(pid);
  if (identity === null) {
    return null;
  }
  const cwd = processCwd(identity);
  return cwd === null ? null : { cwd, pid, startTime: identity.startTime };
}

/**
 * `harness wakes --harness pi|pi-roam --conversation ID [--from ID]`: print `{"seq","text"}` for
 * each wake of the session that has the conversation, under the workspace wake pause, until the
 * input ends. A Pi server records its parent as the session's frontend; with `--from`, after
 * `/new`, it first moves the session from that conversation when the same frontend served it.
 */
export async function harnessWakes(
  io: Io,
  root: string,
  args: string[],
  options: WakesOptions = {},
): Promise<number> {
  const spec = SPECS["harness wakes"];
  let harness: RelayHarness;
  let launch: string;
  let from: string | undefined;
  let pollMs: number;
  let frontend: Frontend | undefined;
  try {
    const { values } = parseOptions(spec.options, args);
    harness = relayHarness(required(values, "harness"));
    launch = required(values, "conversation");
    from = text(values, "from");
    pollMs = duration(values, "poll", DEFAULT_POLL_SECONDS * 1000);
    if (pollMs <= 0) {
      throw new Usage("--poll must be a positive duration such as 2s");
    }
    if (harness !== "pi" && from !== undefined) {
      throw new Usage("--from is only for pi");
    }
    if (![launch, from ?? launch].every((id) => CONVERSATION_ID_PATTERN.test(id))) {
      throw new StoreError("invalid-conversation-id");
    }
    if (harness === "pi") {
      frontend = frontendOf(options.frontendPid ?? process.ppid) ?? undefined;
      if (frontend === undefined) {
        throw new StoreError("frontend-unavailable");
      }
    }
  } catch (error) {
    return fail(io, error, (error) => usage(io, "harness wakes", spec.options, error));
  }
  if (from !== undefined && from !== launch) {
    try {
      await storeFrontendRebind(storeContext(io, root), {
        from,
        frontend: frontend!,
        harness,
        to: launch,
        version: VERSION,
      });
    } catch (error) {
      // The session stays on its earlier conversation; this server waits for a join of its own.
      io.err(`coordination-kit: ${errorMessage(error)}\n`);
    }
  }
  const watch = watchSession(io, root, {
    find: (registry, known) => sessionWithConversation(registry, harness, known),
    ...(frontend === undefined ? {} : { frontend }),
    launch,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const inbox = command(io.entry, root, "msg inbox");
  const write = options.write ?? writeStdoutLine;
  return relay(
    watch,
    pollMs,
    (seq) =>
      withWorkspaceWake(loadLayout(root), () => {
        write(`${JSON.stringify({ seq, text: wakeText(inbox) })}\n`);
        return true;
      }) === true,
    options.input ?? process.stdin,
  );
}

/** Poll until `input` ends (exit 0) or a write fails (exit 1). */
function relay(
  watch: SessionWatch,
  pollMs: number,
  publish: (seq: number) => boolean,
  input: NodeJS.ReadableStream,
): Promise<number> {
  return new Promise((done) => {
    let finished = false;
    const finish = (code: number): void => {
      if (!finished) {
        finished = true;
        clearInterval(timer);
        input.removeAllListeners("data");
        input.pause();
        (input as { destroy?: () => void }).destroy?.();
        done(code);
      }
    };
    const drain = (): void => {
      try {
        watch.wake.poll((wake) => publish(wake.seq));
      } catch {
        finish(1);
      }
    };
    const timer = setInterval(() => {
      watch.replace?.(true);
      drain();
    }, pollMs);
    // The input carries nothing; reading it shows when the relay stops.
    input.on("data", () => undefined);
    input.once("end", () => finish(0));
    input.once("close", () => finish(0));
    input.once("error", () => finish(1));
    drain();
  });
}
