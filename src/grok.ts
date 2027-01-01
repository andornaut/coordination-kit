// The companion of a Grok session, built as dist/grok.js: a process that `session start` runs beside the
// window, as a child of Grok. It connects the session to the wake service, and gives it each notice through a
// second window that it opens unseen on the leader of the first, with the notice as its launch argument.
// Grok queues that behind a running turn or an open question. Nothing here presses a key, because a key
// can answer a question that opens at that moment. It ends with the window, and writes no file.
import { execFileSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";

import { type Notice, subscribe } from "../extensions/pi-roam/service.ts";
import { grokConfig } from "./adapters/grok/config.ts";
import { openConversations } from "./adapters/grok/session.ts";
import { commandFile } from "./adapters/shared/commandFile.ts";
import { optionValue, processIdentity } from "./adapters/shared/process.ts";
import { cliBeside, sessionSubscription } from "./adapters/shared/subscription.ts";

/** How long the companion waits, in milliseconds. */
const TIMES = {
  /** For the second window to open the conversation. */
  attach: 10_000,
  /** Between its looks which conversations the window has open. */
  look: 1_000,
  /** Before a second window ends itself. */
  orphan: 30_000,
  /** Between its looks whether the second window opened the conversation. */
  poll: 50,
  /** Until it ends the second window that did. Grok has the notice after about 10 ms. */
  settle: 2_000,
};
type Times = Readonly<typeof TIMES>;

/**
 * The shell script of a second window, which after MS ends one whose companion died. Only SIGKILL leaves a
 * question open that waits in the first window: Grok answers it as cancelled when a window ends in any other
 * way. In the pane TMUX starts with the path of the socket of the pane's own server, which tmux leaves behind.
 */
const endingItself = (ms: number): string =>
  `(sleep ${ms / 1000}; rm -f "\${TMUX%%,*}"; kill -9 $$) </dev/null >/dev/null 2>&1 & exec "$@"`;

const wait = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

/** Serve the window with the process PID, which was launched with the command line ARGV in ROOT. */
function accompany(pid: number, root: string, argv: readonly string[], times: Times): void {
  const window = processIdentity(pid);
  const file = commandFile(process.env, "grok");
  const leader = optionValue(argv, "--leader-socket");
  const mode = optionValue(argv, "--permission-mode");
  if (window === null || file === null || leader === undefined || mode === undefined) {
    return;
  }
  // The version of the window: an update replaces what `grok` links to.
  const grok = realpathSync(file);
  const cli = cliBeside(import.meta.url);
  let connection: { readonly close: () => void; readonly conversation: string } | undefined;
  /** The notice to give next; a later one covers it. */
  let waiting: Notice | undefined;
  /** The last notice that was tried. It can have arrived also when that is not known. */
  let tried: number | undefined;
  let second: { readonly pid: number; readonly startTime: string } | undefined;
  /** The socket of the tmux server of the second window. */
  let socket: string | undefined;
  let giving = false;
  /** A notice did not arrive, so the wakes of this window ended. */
  let over = false;
  let windows = 0;

  const isOpen = (): boolean => processIdentity(pid)?.startTime === window.startTime;
  const conversations = (of: number): string[] =>
    openConversations(process.env)
      .filter((open) => open.pid === of)
      .map(({ conversation }) => conversation);

  /** The one conversation that the window has open. With several, which one it shows is unknown. */
  const shown = (): string | undefined => {
    const [conversation, ...others] = conversations(pid);
    return others.length === 0 ? conversation : undefined;
  };

  const disconnect = (): void => {
    connection?.close();
    connection = undefined;
    waiting = undefined;
  };

  const endSecond = (): void => {
    if (second !== undefined && processIdentity(second.pid)?.startTime === second.startTime) {
      process.kill(second.pid, "SIGKILL");
    }
    second = undefined;
    if (socket !== undefined) {
      rmSync(socket, { force: true });
      socket = undefined;
    }
  };

  const end = (): void => {
    endSecond();
    process.exit(0);
  };

  /** Give the window the notice TEXT for CONVERSATION. False when it was not sent. */
  const give = async (conversation: string, text: string): Promise<boolean> => {
    windows += 1;
    const env = { ...process.env };
    delete env.TMUX;
    const args = ["--leader", "--leader-socket", leader, "--resume", conversation];
    // A tmux server of its own for each window, which ends with it but leaves its socket file. With one name
    // for all, a new window can meet the server that is ending.
    const server = ["-L", `coordination-kit-grok-${process.pid}-${windows}`, "-f", "/dev/null"];
    const ending = endingItself(times.orphan);
    const printed = execFileSync(
      "tmux",
      [
        ...[...server, "new-session", "-d", "-P", "-F", "#{pane_pid} #{socket_path}"],
        ...["-x", "120", "-y", "40"],
        ...["/bin/sh", "-c", ending, "sh", grok, ...args, "--permission-mode", mode, text],
      ],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: times.attach },
    ).trimEnd();
    const space = printed.indexOf(" ");
    const started = Number(printed.slice(0, space));
    socket = printed.slice(space + 1);
    second = processIdentity(started) ?? undefined;
    const deadline = Date.now() + times.attach;
    while (!conversations(started).includes(conversation)) {
      if (second === undefined || Date.now() >= deadline) {
        return false;
      }
      // eslint-disable-next-line no-await-in-loop
      await wait(times.poll);
    }
    await wait(times.settle);
    return true;
  };

  const deliver = async (): Promise<void> => {
    if (giving) {
      return;
    }
    giving = true;
    while (waiting !== undefined) {
      const { seq, text } = waiting;
      const conversation = shown();
      waiting = undefined;
      if (conversation === undefined || conversation !== connection?.conversation) {
        // The next connection gets the notice again.
        disconnect();
      } else {
        tried = seq;
        // eslint-disable-next-line no-await-in-loop
        over = !(await give(conversation, text).catch(() => false));
        endSecond();
        if (over) {
          disconnect();
        }
      }
    }
    giving = false;
  };

  const look = (): void => {
    if (!isOpen()) {
      end();
    }
    const conversation = over ? undefined : shown();
    if (conversation === connection?.conversation) {
      return;
    }
    disconnect();
    if (conversation !== undefined) {
      const own = subscribe(
        sessionSubscription(cli, root, "grok", conversation),
        (notice: Notice) => {
          if (notice.seq !== tried) {
            waiting = notice;
            void deliver();
          }
        },
      );
      connection = { close: own.close, conversation };
    }
  };

  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
    process.on(signal, end);
  }
  setInterval(look, times.look);
}

/** Run the command line ARGV of the companion. */
export function companion(
  [what, first, root, ...argv]: readonly string[],
  times: Times = TIMES,
): void {
  if (what === "config" && first !== undefined) {
    process.stdout.write(grokConfig(process.env, JSON.parse(first) as object));
  } else if (what === "wake" && root !== undefined) {
    accompany(Number(first), root, argv, times);
  } else {
    process.stderr.write("coordination-kit: session start starts this for a Grok session\n");
    process.exitCode = 2;
  }
}

if (import.meta.main) {
  companion(process.argv.slice(2));
}
