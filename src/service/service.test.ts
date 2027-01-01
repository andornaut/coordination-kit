import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, Socket } from "node:net";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { type Notice, PROTOCOLS, readLines, subscribe } from "../../extensions/pi-roam/service.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import { probeService } from "./probe.ts";
import { startService } from "./server.ts";

// A command that counts its runs in its state, records its inputs and announces what `note` holds.
const COMMAND = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8"));
appendFileSync("runs", JSON.stringify(input) + "\\n");
if (existsSync("broken")) { console.error("broken install"); process.exit(3); }
const text = existsSync("note") ? readFileSync("note", "utf8") : "";
const last = input.state?.text ?? "";
const seq = (input.state?.seq ?? 0) + (text === last ? 0 : 1);
console.log(JSON.stringify({
  notices: text === last ? [] : [{ seq, text }],
  state: { seq, text },
  watch: [process.cwd() + "/note"],
}));
`;

async function fixture({ sweepMs }: { sweepMs?: number } = {}) {
  const base = scratchDirectory("coordination-kit-service-");
  const path = join(base, "run", "service.sock");
  const cwd = join(base, "work");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "command.mjs"), COMMAND);
  const log: string[] = [];
  const start = () =>
    startService({
      log: (level, line) => log.push(`${level} ${line}`),
      path,
      retryMs: 20,
      ...(sweepMs === undefined ? {} : { sweepMs }),
      version: "9.9.9",
    });
  const service = { current: await start() };
  onTestFinished(() => service.current.close());
  return {
    cwd,
    log,
    path,
    runs: () =>
      existsSync(join(cwd, "runs"))
        ? readFileSync(join(cwd, "runs"), "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as { event: string; id: string; state: unknown })
        : [],
    service,
    start,
    subscription: {
      command: [process.execPath, join(cwd, "command.mjs")],
      cwd,
      env: { ONLY: "this" },
    },
  };
}

type Served = Awaited<ReturnType<typeof fixture>>;

/**
 * SERVED with another command: SCRIPT, which can use `run`, the number of this run, and prints the OUTPUT
 * that it makes. Each run records its input and announces its number.
 */
const running = (served: Served, output: string, script = ""): Served => ({
  ...served,
  subscription: {
    ...served.subscription,
    command: [
      process.execPath,
      "-e",
      `const { appendFileSync, readFileSync } = require("node:fs");
      const input = readFileSync(0, "utf8");
      appendFileSync("runs", input);
      const run = (JSON.parse(input).state ?? 0) + 1;
      ${script}
      const notices = [{ seq: run, text: "ran" }];
      console.log(JSON.stringify({ notices, state: run, watch: [], ...${output} }));`,
    ],
  },
});

function client({ path, subscription }: Served) {
  const notices: Notice[] = [];
  const { close } = subscribe(subscription, (notice) => notices.push(notice), {
    path,
    retryMs: 20,
  });
  onTestFinished(close);
  return { close, notices };
}

// Protocol 1, byte for byte. Never edit it: a change to the frames is a protocol of its own, which
// services and clients of other kit versions do not take for this one.
it("speaks protocol 1 as published", async () => {
  const { cwd, path, runs, subscription } = await fixture();
  // Whoever can connect runs commands as the user.
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(join(cwd, "note"), "hello");
  const socket = connect(path);
  let received = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => (received += chunk));
  await vi.waitFor(() =>
    expect(received).toBe('{"protocols":[1],"service":"coordination-kit","version":"9.9.9"}\n'),
  );
  received = "";
  socket.write('{"protocol":1,"status":true}\n');
  await vi.waitFor(() =>
    expect(received).toMatch(/^\{"pid":\d+,"startedAt":"[^"]+","subscriptions":0\}\n$/u),
  );
  received = "";
  socket.write(`{"protocol":1,"subscribe":${JSON.stringify(subscription)}}\n`);
  await vi.waitFor(() => expect(received).toBe('{"seq":1,"text":"hello"}\n'));
  expect(Object.keys(subscription)).toEqual(["command", "cwd", "env"]);
  expect(Object.keys(runs()[0]!)).toEqual(["event", "id", "state"]);
  socket.end();
  await vi.waitFor(() => expect(runs().at(-1)!.event).toBe("close"));
});

it("runs the command at the start, for each change and at the end, with its last state", async () => {
  const served = await fixture();
  const { close, notices } = client(served);
  await vi.waitFor(() => expect(served.runs().length).toBeGreaterThan(0));
  writeFileSync(join(served.cwd, "note"), "one");
  await vi.waitFor(() => expect(notices).toEqual([{ seq: 1, text: "one" }]));
  writeFileSync(join(served.cwd, "note"), "two");
  await vi.waitFor(() => expect(notices.at(-1)).toEqual({ seq: 2, text: "two" }));
  close();
  await vi.waitFor(() => expect(served.runs().at(-1)!.event).toBe("close"));
  const runs = served.runs();
  expect(runs[0]).toMatchObject({ event: "open", state: null });
  expect(new Set(runs.slice(1, -1).map(({ event }) => event))).toEqual(new Set(["change"]));
  expect(runs.at(-1)).toMatchObject({ state: { seq: 2, text: "two" } });
  expect(new Set(runs.map(({ id }) => id)).size).toBe(1);
});

it("runs the command again after the time that it asked for", async () => {
  const served = running(await fixture(), "{ after: 1 }");
  client(served);
  await vi.waitFor(() => expect(served.runs().length).toBeGreaterThan(2), 4000);
});

it("sees a change of a file that came during the first run to name it", async () => {
  const served = running(
    await fixture(),
    '{ watch: [process.cwd() + "/note"] }',
    'if (run === 1) { appendFileSync("note", "changed after it was read"); }',
  );
  const { notices } = client(served);
  await vi.waitFor(() => expect(notices).toHaveLength(2), 4000);
});

it("sees a file in a folder that did not exist when it was named", async () => {
  const served = running(
    await fixture({ sweepMs: 20 }),
    '{ watch: [process.cwd() + "/new/note"] }',
  );
  const { notices } = client(served);
  // The second run reads again what the first one named.
  await vi.waitFor(() => expect(notices).toHaveLength(2), 4000);
  mkdirSync(join(served.cwd, "new"));
  writeFileSync(join(served.cwd, "new", "note"), "here");
  await vi.waitFor(() => expect(notices.length).toBeGreaterThan(2), 4000);
}, 10_000);

it("runs at most four commands at once, and the others after them", async () => {
  const served = running(
    await fixture(),
    "{}",
    `appendFileSync("log", "+");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    appendFileSync("log", "-");`,
  );
  const clients = Array.from({ length: 6 }, () => client(served));
  await vi.waitFor(
    () => expect(clients.map(({ notices }) => notices.length)).toEqual(Array(6).fill(1)),
    4000,
  );
  let most = 0;
  let now = 0;
  for (const mark of readFileSync(join(served.cwd, "log"), "utf8")) {
    now += mark === "+" ? 1 : -1;
    most = Math.max(most, now);
  }
  expect(most).toBeLessThanOrEqual(4);
});

it("ends a command that prints more than 1 MiB", async () => {
  const served = running(
    await fixture(),
    "{}",
    `process.stdout.write(" ".repeat(1024 * 1024 + 1));
    setTimeout(() => undefined, 6000);`,
  );
  const { notices } = client(served);
  await vi.waitFor(
    () => expect(served.log.join("\n")).toContain("the command ended with SIGTERM"),
    4000,
  );
  expect(notices).toEqual([]);
}, 10_000);

it("closes a connection that subscribes twice, and ends its first subscription", async () => {
  const { path, runs, subscription } = await fixture();
  const socket = connect(path);
  onTestFinished(() => void socket.destroy());
  let closed = false;
  socket.on("close", () => (closed = true)).resume();
  const frame = `${JSON.stringify({ protocol: 1, subscribe: subscription })}\n`;
  socket.write(frame + frame);
  await vi.waitFor(() => expect(closed).toBe(true), 4000);
  await vi.waitFor(() => expect(runs().at(-1)?.event).toBe("close"), 4000);
  expect(new Set(runs().map(({ id }) => id)).size).toBe(1);
}, 10_000);

it("tries a command that fails again, and says why", async () => {
  const served = await fixture();
  writeFileSync(join(served.cwd, "broken"), "");
  writeFileSync(join(served.cwd, "note"), "later");
  const { notices } = client(served);
  // Only the first failure of a cause is a warning.
  await vi.waitFor(() => expect(served.log.length).toBeGreaterThan(3));
  rmSync(join(served.cwd, "broken"));
  await vi.waitFor(() => expect(notices).toEqual([{ seq: 1, text: "later" }]));
  const failed = `${served.cwd}: the command ended with 3: broken install; next try in 1 s`;
  expect(served.log.slice(0, 3)).toEqual([
    `debug ${served.cwd}: a session connected`,
    `warning ${failed}`,
    `debug ${failed}`,
  ]);
  expect(served.log.at(-2)).toMatch(/^info .*: works again after \d+ failures$/u);
});

it("has its clients connect again after a restart", async () => {
  const served = await fixture();
  client(served);
  await vi.waitFor(() => expect(served.runs().length).toBeGreaterThan(0));
  await served.service.current.close();
  const before = served.runs();
  // The client lives on, so the command gets no last run.
  expect(before.at(-1)!.event).not.toBe("close");
  await served.start().then((service) => {
    served.service.current = service;
  });
  await vi.waitFor(() =>
    expect(served.runs().slice(before.length)[0]).toMatchObject({ event: "open" }),
  );
});

it("starts one of several services that start at once, and the others do not end it", async () => {
  const served = await fixture();
  await served.service.current.close();
  const starts = await Promise.allSettled([1, 2, 3, 4].map(() => served.start()));
  const started = starts.flatMap((each) => (each.status === "fulfilled" ? [each.value] : []));
  expect(started).toHaveLength(1);
  onTestFinished(() => started[0]!.close());
  expect(await probeService({ COORDINATION_KIT_SERVICE_SOCKET: served.path })).toMatchObject({
    state: "running",
  });
});

it("keeps a file that is no socket at its path", async () => {
  const served = await fixture();
  await served.service.current.close();
  writeFileSync(served.path, "mine");
  await expect(served.start()).rejects.toThrow("is no socket");
  expect(readFileSync(served.path, "utf8")).toBe("mine");
  rmSync(served.path);
  served.service.current = await served.start();
});

it("refuses a second service, and takes over the socket of one that crashed", async () => {
  const served = await fixture();
  await expect(served.start()).rejects.toThrow("a service already runs");
  await served.service.current.close();
  const crashing =
    'require("node:net").createServer()' +
    '.listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))';
  spawnSync(process.execPath, ["-e", crashing, served.path]);
  expect(existsSync(served.path)).toBe(true);
  served.service.current = await served.start();
  expect(await probeService({ COORDINATION_KIT_SERVICE_SOCKET: served.path })).toMatchObject({
    protocols: PROTOCOLS,
    state: "running",
    status: { pid: process.pid, subscriptions: 0 },
    version: "9.9.9",
  });
});

it.each(["removed", "replaced"])("refuses a socket %s during the probe", async (change) => {
  const base = scratchDirectory("service-change-");
  const path = join(base, "s.sock");
  const next = join(base, "next.sock");
  const original = createServer();
  const replacement = createServer();
  original.listen(path);
  await once(original, "listening");
  onTestFinished(() => void original.close());
  replacement.listen(next);
  await once(replacement, "listening");
  onTestFinished(() => void replacement.close());
  const inode = lstatSync(next, { bigint: true }).ino;

  // Make the real connect fail with ENOENT, then change the path before the probe handles it.
  const spy = vi.spyOn(Socket.prototype, "connect");
  spy.mockImplementationOnce(function (this: Socket) {
    renameSync(path, join(base, "old.sock"));
    if (change === "replaced") {
      this.once("error", () => renameSync(next, path));
    }
    return this.connect(path);
  });
  try {
    const start = startService({ path, version: "9.9.9", log: () => undefined });
    await expect(start.then((service) => service.close())).rejects.toThrow(
      "changed during the service probe",
    );
    if (change === "replaced") {
      expect(lstatSync(path, { bigint: true }).ino).toBe(inode);
    } else {
      expect(existsSync(path)).toBe(false);
    }
  } finally {
    spy.mockRestore();
  }
});

it("tells a service of other protocols from one that does not answer, and sends it nothing", async () => {
  const path = join(scratchDirectory("coordination-kit-service-"), "s.sock");
  const env = { COORDINATION_KIT_SERVICE_SOCKET: path };
  expect(await probeService(env)).toMatchObject({ protocols: null, state: "unreachable" });
  let received = "";
  const other = createServer((socket) => {
    socket.on("data", (chunk) => (received += chunk.toString()));
    socket.on("error", () => undefined);
    socket.end('{"service":"coordination-kit","version":"77.0.0","protocols":[98,99]}\n');
  });
  await new Promise<void>((done) => {
    other.listen(path, done);
  });
  onTestFinished(() => void other.close());
  expect(await probeService(env)).toMatchObject({
    clientProtocols: PROTOCOLS,
    protocols: [98, 99],
    state: "incompatible",
    version: "77.0.0",
  });
  const { close } = subscribe({ command: ["x"], cwd: "/", env: {} }, () => undefined, {
    path,
    retryMs: 5,
  });
  await new Promise((done) => {
    setTimeout(done, 60);
  });
  close();
  expect(received).toBe("");
});

it.each([
  { name: "complete", suffix: "\n" },
  { name: "unfinished", suffix: "" },
])("limits $name lines to 1 MiB of UTF-8", ({ suffix }) => {
  const socket = new Socket();
  const receive = vi.fn();
  readLines(socket, receive);
  const available = 1024 * 1024 - Buffer.byteLength(JSON.stringify({ x: "" }));
  const line = JSON.stringify({ x: "é".repeat(available / 2) });
  socket.emit("data", Buffer.from(`${line}\n`));
  expect(receive).toHaveBeenCalledTimes(1);
  socket.emit("data", Buffer.from(`${line} ${suffix}`));
  expect(socket.destroyed).toBe(true);
  expect(receive).toHaveBeenCalledTimes(1);
});

it("closes immediately when an incomplete UTF-8 character exceeds 1 MiB", () => {
  const socket = new Socket();
  const receive = vi.fn();
  readLines(socket, receive);
  socket.emit("data", Buffer.alloc(1024 * 1024, " "));
  expect(socket.destroyed).toBe(false);
  socket.emit("data", Buffer.from([0xc3]));
  expect(socket.destroyed).toBe(true);
  expect(receive).not.toHaveBeenCalled();
});

it("decodes a UTF-8 character split across chunks", () => {
  const socket = new Socket();
  const receive = vi.fn();
  readLines(socket, receive);
  const line = Buffer.from('{"x":"é"}\n');
  const split = line.indexOf("é") + 1;
  socket.emit("data", line.subarray(0, split));
  socket.emit("data", line.subarray(split));
  expect(receive).toHaveBeenCalledWith({ x: "é" });
  socket.destroy();
});

it("stops reading buffered lines when the receiver closes the socket", () => {
  const socket = new Socket();
  const receive = vi.fn(() => socket.destroy());
  readLines(socket, receive);
  socket.emit("data", Buffer.from("{}\n{}\n"));
  expect(receive).toHaveBeenCalledTimes(1);
});

it("shuts down with an idle connection that never subscribed", async () => {
  const path = join(scratchDirectory("service-idle-"), "s.sock");
  const service = await startService({ path, version: "9.9.9", log: () => undefined });
  const socket = connect(path);
  await once(socket, "data");
  const closing = service.close();
  try {
    await vi.waitFor(() => expect(socket.destroyed).toBe(true));
  } finally {
    socket.destroy();
    await closing;
  }
});

it.runIf(process.platform === "linux")("keeps a live socket when access is denied", async () => {
  const path = join(scratchDirectory("service-denied-"), "s.sock");
  const other = createServer();
  other.listen(path);
  await once(other, "listening");
  onTestFinished(() => void other.close());
  chmodSync(path, 0o000);
  const start = startService({ path, version: "9.9.9", log: () => undefined });
  await expect(start).rejects.toMatchObject({ code: "EACCES" });
  expect(existsSync(path)).toBe(true);
});

const greeting = { protocols: [1], service: "coordination-kit", version: "9.9.9" };
const status = { pid: 1, startedAt: "2026-01-01T00:00:00Z", subscriptions: 0 };

it.each([
  { name: "another service", hello: { ...greeting, service: "other" }, reply: status },
  { name: "mixed protocols", hello: { ...greeting, protocols: [1, "2"] }, reply: status },
  { name: "a zero pid", hello: greeting, reply: { ...status, pid: 0 } },
  { name: "an invalid date", hello: greeting, reply: { ...status, startedAt: "bad" } },
  { name: "a negative count", hello: greeting, reply: { ...status, subscriptions: -1 } },
])("reports the service as unreachable for $name", async ({ hello, reply }) => {
  const path = join(scratchDirectory("service-probe-"), "s.sock");
  const other = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => socket.end(`${JSON.stringify(reply)}\n`));
    socket.write(`${JSON.stringify(hello)}\n`);
  });
  other.listen(path);
  await once(other, "listening");
  onTestFinished(() => void other.close());
  expect(await probeService({ COORDINATION_KIT_SERVICE_SOCKET: path })).toMatchObject({
    state: "unreachable",
    status: null,
  });
});
