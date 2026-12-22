// The wake filter as a real child process of a frontend that changes its directory.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import { groupDirectory } from "./session-plan.ts";

const TIMEOUT_MS = 30000;
const bin = fileURLToPath(new URL("./bin.ts", import.meta.url));

/** Starts the filter, moves on request and reports the filter's exit. */
const FRONTEND = `
const { spawn } = require("node:child_process");
const filter = spawn(process.execPath, process.argv.slice(2), { stdio: ["inherit", "inherit", "inherit"] });
process.send({ pid: filter.pid });
filter.on("exit", (code) => process.send({ code }, () => process.exit()));
process.on("message", (directory) => { process.chdir(directory); process.send({ moved: directory }); });
`;
/** Answers each input line, and wakes, exits or splits a line on request. */
const SERVER = `
const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const wake = (seq) => say({ method: "notifications/claude/channel", params: { seq } });
process.stderr.write("server " + process.pid + " " + process.env.CLAUDE_CODE_SESSION_ID + "\\n");
process.on("SIGTERM", () => process.exit(9));
const input = require("node:readline").createInterface({ input: process.stdin });
input.on("line", (line) => {
  const [name, value] = line.split(" ");
  if (name === "wake") wake(Number(value));
  else if (name === "exit") process.exit(Number(value));
  else if (name === "split") {
    const bytes = Buffer.from(JSON.stringify({ reply: "é" }) + "\\n");
    process.stdout.write(bytes.subarray(0, 11));
    setTimeout(() => process.stdout.write(bytes.subarray(11)), 50);
  } else say({ reply: line });
});
input.on("close", () => process.exit(3));
`;

async function until(what: string, check: () => boolean): Promise<void> {
  for (const end = Date.now() + 15000; !check();) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await delay(10);
  }
}

/** Whether PID runs. A zombie that nothing reaped does not. */
function runs(pid: number): boolean {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function frontend(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wake-filter-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const launch = join(dir, "root");
  const checkout = join(launch, "app");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(groupDirectory(launch), { recursive: true });
  const script = join(dir, "frontend.cjs");
  const server = join(dir, "server.cjs");
  writeFileSync(script, FRONTEND);
  writeFileSync(server, SERVER);
  // Unlike a pipe from fork, this input stays open when the frontend exits.
  const path = join(dir, "input");
  execFileSync("mkfifo", [path]);
  const both = openSync(path, "r+");
  const [source, input] = [openSync(path, "r"), openSync(path, "w")];
  closeSync(both);
  const child = fork(script, [bin, "wake-filter", launch, process.execPath, server], {
    cwd: launch,
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: "session" },
    execArgv: [],
    stdio: [source, "pipe", "pipe", "ipc"],
  });
  closeSync(source);
  t.onTestFinished(() => void child.kill("SIGKILL"));
  const seen: { pid?: number; code?: number; moved?: string } = {};
  child.on("message", (message) => void Object.assign(seen, message));
  let output = "";
  let errors = "";
  child.stdout!.setEncoding("utf8").on("data", (text: string) => (output += text));
  child.stderr!.setEncoding("utf8").on("data", (text: string) => (errors += text));
  await until("the server starts", () => /server \d+ session\n/.test(errors));
  const lines = () =>
    output
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        const { params, reply } = JSON.parse(line);
        return params ? params.seq : reply;
      });
  return {
    checkout,
    child,
    endInput: () => closeSync(input),
    filter: seen.pid!,
    launch,
    lines,
    seen,
    server: Number(/server (\d+)/.exec(errors)![1]),
    send: (...text: string[]) => writeSync(input, text.map((line) => `${line}\n`).join("")),
    async move(directory: string) {
      child.send(directory);
      await until("the frontend moves", () => seen.moved === directory);
    },
  };
}

test(
  "wakes wait in order while the frontend is in its launch or group directory, and nothing else does",
  { timeout: TIMEOUT_MS },
  async (t) => {
    const { checkout, launch, lines, move, seen, send } = await frontend(t);
    send("wake 1", "a", "wake 2", "split");
    await until("the replies pass", () => lines().length === 2);
    const before = ["a", "é"];
    assert.deepEqual(lines(), before);
    await move(groupDirectory(launch));
    await delay(600);
    assert.deepEqual(lines(), before);
    await move(checkout);
    await until("the wakes are released", () => lines().length === 4);
    assert.deepEqual(lines(), [...before, 1, 2]);
    send("wake 3", "c");
    await until("a wake in the checkout passes", () => lines().length === 6);
    assert.deepEqual(lines().slice(4), [3, "c"]);
    // The filter holds again, and ends with the server's exit code without the held wake.
    await move(launch);
    send("wake 4", "exit 7");
    await until("the filter exits", () => seen.code !== undefined);
    assert.equal(seen.code, 7);
    assert.equal(lines().length, 6);
  },
);

test(
  "the filter and its server end with their input, a signal or the frontend",
  { timeout: TIMEOUT_MS },
  async (t) => {
    for (const [end, code] of [
      [({ endInput }) => endInput(), 3],
      [({ filter }) => process.kill(filter, "SIGTERM"), 9],
      [({ filter }) => process.kill(filter, "SIGKILL"), null],
      // The test holds the input open, so only the frontend's directory tells that it is gone.
      [({ child }) => child.kill("SIGKILL"), undefined],
    ] as [(session: Awaited<ReturnType<typeof frontend>>) => void, number | null | undefined][]) {
      // eslint-disable-next-line no-await-in-loop
      const session = await frontend(t);
      const { filter, lines, seen, send, server } = session;
      send("wake 1", "a");
      // eslint-disable-next-line no-await-in-loop
      await until("the wake is held", () => lines().length === 1);
      end(session);
      // eslint-disable-next-line no-await-in-loop
      await until("both processes end", () => !runs(filter) && !runs(server));
      if (code !== undefined) {
        // eslint-disable-next-line no-await-in-loop
        await until("the frontend reports", () => seen.code !== undefined);
        assert.equal(seen.code, code);
      }
      assert.deepEqual(lines(), ["a"]);
    }
  },
);
