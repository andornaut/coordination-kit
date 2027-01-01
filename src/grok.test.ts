import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it, onTestFinished, vi } from "vitest";

import { processIdentity } from "./adapters/shared/process.ts";
import { scratchDirectory } from "./core/testFixtures.ts";
import { grokLaunch } from "./launch/grok/companion.ts";
import { testService } from "./service/testService.ts";

const COMPANION = fileURLToPath(new URL("grok.ts", import.meta.url));
const PROCESS = new URL("adapters/shared/process.ts", import.meta.url).href;
const OWN = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";

// A Grok that notes its command line and every signal that it can see, and then has a row, as MODE says.
const GROK = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { processIdentity } from ${JSON.stringify(PROCESS)};
const { GROK_CONFIG, HOME } = process.env;
const argv = process.argv.slice(2);
const second = argv.at(-1).startsWith("notice");
const say = (file, value) => appendFileSync(HOME + "/" + file, JSON.stringify(value) + "\\n");
for (const signal of Object.keys(constants.signals).filter((name) => name !== "SIGCHLD")) {
  try { process.on(signal, () => say("signals", signal)); } catch {}
}
process.stdin.on("data", (key) => say("keys", String(key)));
const tmux = process.env.TMUX ?? null;
say(second ? "second" : "window", { argv, config: GROK_CONFIG, pid: process.pid, tmux });
const mode = second ? readFileSync(HOME + "/mode", "utf8") : "attach";
if (mode !== "none") {
  const file = HOME + "/.grok/active_sessions.json";
  let rows = [];
  try { rows = JSON.parse(readFileSync(file, "utf8")); } catch {}
  const { startTime } = processIdentity(process.pid);
  rows.push({ pid: process.pid, pid_start: Number(startTime), session_id: mode === "other" ? "${OTHER}" : "${OWN}" });
  writeFileSync(file, JSON.stringify(rows));
}
setInterval(() => {}, 1000);
`;

// A tmux that notes each call, runs the command of a new session, and leaves the socket file of its server.
const TMUX = `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (process.env.TMUX !== undefined) throw new Error("the server of the user");
const socket = process.env.HOME + "/sockets dir/" + argv[1];
writeFileSync(socket, "");
appendFileSync(process.env.HOME + "/tmux", JSON.stringify(argv) + "\\n");
const [file, ...args] = argv.slice(argv.indexOf("/bin/sh"));
const child = spawn(file, args, {
  detached: true,
  env: { ...process.env, TMUX: socket + ",1,0" },
  stdio: ["pipe", "ignore", "ignore"],
});
console.log(child.pid + " " + socket);
process.exit();
`;

// Moves the clock of the companion forward by the milliseconds in the file "later", when there is one.
const CLOCK = `
import { readFileSync } from "node:fs";
if (process.argv[2] === "wake") {
  const { now } = Date;
  Date.now = () => {
    let later = 0;
    try { later = Number(readFileSync(process.env.HOME + "/later", "utf8")); } catch {}
    return now() + later;
  };
}
`;

/** A window with one conversation, opened as a launch of the kit does, and its companion. */
async function opened({ sleep }: { sleep?: string } = {}) {
  const base = realpathSync(scratchDirectory("ck-grok-"));
  const bin = join(base, "bin");
  const sockets = join(base, "sockets dir");
  for (const directory of [bin, join(base, ".grok"), sockets]) {
    mkdirSync(directory);
  }
  // The socket of another server of the user.
  writeFileSync(join(sockets, "default"), "");
  const program = (name: string, text: string) =>
    writeFileSync(join(bin, name), text, { mode: 0o755 });
  // The command is a link to the file of its version.
  program("grok-1", GROK);
  symlinkSync(join(bin, "grok-1"), join(bin, "grok"));
  program("tmux", TMUX);
  if (sleep !== undefined) {
    program("sleep", sleep);
  }
  const mode = (name: string) => writeFileSync(join(base, "mode"), name);
  mode("attach");
  const clock = join(base, "clock.mjs");
  writeFileSync(clock, CLOCK);
  const service = await testService(base);
  const env = {
    COORDINATION_KIT_SERVICE_SOCKET: service.path,
    GROK_CONFIG: '{"ui":{"a":1}}',
    HOME: base,
    NODE_OPTIONS: `--import=${clock}`,
    PATH: `${bin}:${process.env.PATH}`,
    TMUX: "/user/tmux,1,0",
  };
  const entry = join(base, "dist", "cli.js");
  mkdirSync(join(base, "dist"));
  writeFileSync(entry, "");
  symlinkSync(COMPANION, join(base, "dist", "grok.js"));
  const { leader, relay } = grokLaunch(base, { entry, env }, { conversation: OWN }, { model: "m" });
  const [file, ...args] = relay!.map((word) => (word.endsWith("/grok.js") ? COMPANION : word));
  const options = ["--leader", "--leader-socket", leader!, "--session-id", OWN];
  const window = spawn(file!, [...args, "grok", ...options, "--permission-mode", "auto"], {
    env,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const read = <T>(name: string): T[] =>
    existsSync(join(base, name))
      ? readFileSync(join(base, name), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as T)
      : [];
  const seconds = () =>
    read<{ argv: string[]; config: string; pid: number; tmux: string }>("second");
  onTestFinished(() => {
    for (const { pid } of [...seconds(), { pid: window.pid! }]) {
      if (processIdentity(pid) !== null) {
        process.kill(pid, "SIGKILL");
      }
    }
  });
  await vi.waitFor(() => expect(service.subscribed).toHaveLength(1), 10_000);
  const rows = join(base, ".grok", "active_sessions.json");
  const [own] = JSON.parse(readFileSync(rows, "utf8")) as { pid: number; pid_start: number }[];
  return {
    ...service,
    bin,
    /** The process of the companion. */
    client: () => Number(service.subscribed[0]!.at(-1)),
    /** Move the clock of the companion to MS after the time. */
    later: (ms: number) => {
      // In one step, because the companion reads the file at any time.
      writeFileSync(join(base, "next"), String(ms));
      renameSync(join(base, "next"), join(base, "later"));
    },
    leader: leader!,
    mode,
    read,
    seconds,
    /** Let the window have the conversations IDS open. */
    show: (...ids: string[]) =>
      writeFileSync(rows, JSON.stringify(ids.map((id) => ({ ...own!, session_id: id })))),
    sockets: () => readdirSync(sockets),
    window,
  };
}

/**
 * That no window got a key or a signal that it can see, and that tmux only started servers of its own, whose
 * socket files are gone.
 */
function untouched({ client, read, sockets }: Awaited<ReturnType<typeof opened>>) {
  expect([read("keys"), read("signals")]).toEqual([[], []]);
  expect(sockets()).toEqual(["default"]);
  for (const [index, call] of read<string[]>("tmux").entries()) {
    expect(call.slice(0, 11)).toEqual([
      ...["-L", `coordination-kit-grok-${client()}-${index + 1}`, "-f", "/dev/null"],
      ...["new-session", "-d", "-P", "-F", "#{pane_pid} #{socket_path}", "-x", "120"],
    ]);
    expect(call.filter((word) => /^(?:send|kill|paste|set-buffer|;)/u.test(word))).toEqual([]);
  }
}

const gone = (pid: number) => () => expect(processIdentity(pid)).toBeNull();
const pause = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

it("gives a notice as the argument of a second window, which it then kills", async () => {
  const found = await opened();
  const { bin, client, connections, drop, leader, notify, read, seconds, subscribed } = found;
  expect(subscribed[0]!.slice(2)).toEqual([
    ...["--workspace", expect.any(String), "wake", "next", "--harness", "grok"],
    ...["--conversation", OWN, "--client", String(client())],
  ]);
  notify("notice one", 0);
  await vi.waitFor(() => expect(seconds()).toHaveLength(1), 5_000);
  const [first] = seconds();
  const began = Date.now();
  expect(first!.argv).toEqual([
    ...["--leader", "--leader-socket", leader, "--resume", OWN, "--permission-mode", "auto"],
    "notice one",
  ]);
  expect(read<string[]>("tmux")[0]).toContain(join(bin, "grok-1"));
  expect(first!.config).toBe('{"ui":{"a":1},"models":{"default":"m"}}');
  expect(first!.tmux).toMatch(/\/sockets dir\/coordination-kit-grok-\d+-1,1,0$/u);
  expect(read<{ config: string }>("window")[0]!.config).toBe(first!.config);
  // Of those that come meanwhile only the last one counts.
  notify("notice two", 1);
  notify("notice three", 2);
  await vi.waitFor(gone(first!.pid), 5_000);
  expect(Date.now() - began).toBeGreaterThan(1_500);
  await vi.waitFor(() => expect(seconds()).toHaveLength(2), 5_000);
  expect(seconds()[1]!.argv.at(-1)).toBe("notice three");
  // After a restart of the service, the same notice comes again.
  drop();
  await vi.waitFor(() => expect(subscribed).toHaveLength(2), 5_000);
  notify("notice three", 2);
  await vi.waitFor(gone(seconds()[1]!.pid), 5_000);
  await pause(500);
  expect([seconds().length, connections()]).toEqual([2, 1]);
  untouched(found);
}, 30_000);

it("is connected only while the window has exactly one conversation open, and follows that", async () => {
  const found = await opened();
  const { connections, notify, seconds, show, subscribed } = found;
  show(OWN, OTHER);
  // Before the next look, the notice is not given.
  notify("notice early", 1);
  await vi.waitFor(() => expect(connections()).toBe(0), 5_000);
  show();
  await pause(1_500);
  expect([connections(), subscribed.length, seconds().length]).toEqual([0, 1, 0]);
  show(OTHER);
  await vi.waitFor(() => expect(subscribed).toHaveLength(2), 5_000);
  expect(subscribed[1]).toContain(OTHER);
  untouched(found);
}, 20_000);

it.each(["none", "other"])(
  "ends the wakes of the window when the second one gets no row of the conversation: %s",
  async (mode) => {
    const found = await opened();
    found.mode(mode);
    found.notify("notice lost");
    await vi.waitFor(() => expect(found.seconds()).toHaveLength(1), 5_000);
    // It has 10 seconds to open the conversation.
    found.later(5_000);
    await pause(300);
    expect(processIdentity(found.seconds()[0]!.pid)).not.toBeNull();
    found.notify("notice behind it", 2);
    found.later(10_000);
    await vi.waitFor(gone(found.seconds()[0]!.pid), 5_000);
    await vi.waitFor(() => expect(found.connections()).toBe(0));
    // Longer than until the next look at the window.
    await pause(1_500);
    expect([found.subscribed.length, found.seconds().length]).toEqual([1, 1]);
    untouched(found);
    // It still ends with the window.
    const client = found.client();
    found.window.kill("SIGKILL");
    await vi.waitFor(gone(client), 5_000);
  },
  30_000,
);

it("ends with the window, and kills the second one", async () => {
  const found = await opened();
  found.mode("none");
  found.notify("notice");
  await vi.waitFor(() => expect(found.seconds()).toHaveLength(1), 5_000);
  found.window.kill("SIGKILL");
  await vi.waitFor(gone(found.client()), 5_000);
  await vi.waitFor(gone(found.seconds()[0]!.pid));
  untouched(found);
}, 20_000);

it("leaves no second window when it is killed itself", async () => {
  const found = await opened({ sleep: "#!/bin/sh\nexec /bin/sleep 2\n" });
  found.mode("none");
  found.notify("notice");
  await vi.waitFor(() => expect(found.seconds()).toHaveLength(1), 5_000);
  process.kill(found.client(), "SIGKILL");
  await vi.waitFor(gone(found.seconds()[0]!.pid), 8_000);
  untouched(found);
}, 20_000);
