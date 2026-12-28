import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { type Notice, PROTOCOLS, subscribe } from "../../extensions/pi-roam/service.ts";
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

async function fixture() {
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

function client({ path, subscription }: Awaited<ReturnType<typeof fixture>>) {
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
  expect(runs.at(-1)).toMatchObject({ state: { seq: 2, text: "two" } });
  expect(new Set(runs.map(({ id }) => id)).size).toBe(1);
});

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
