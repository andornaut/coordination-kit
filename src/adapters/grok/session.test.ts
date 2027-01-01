import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { scratchDirectory } from "../../core/testFixtures.ts";
import { processIdentity } from "../shared/process.ts";
import {
  grokConversation,
  grokExists,
  grokHome,
  grokRunning,
  openConversations,
  openedBeside,
} from "./session.ts";

const id = (n: number) => `00000000-0000-4000-8000-0000000000${n}`;

/** A home with the folder of Grok, and a window that was launched with the conversation id(11). */
async function setup() {
  const base = scratchDirectory("ck-grok-");
  const home = join(base, ".grok");
  mkdirSync(home);
  const program = join(base, "grok");
  symlinkSync("/bin/sh", program);
  const args = ["-c", "echo ready; read _", "grok", "--resume", id(11)];
  const window = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void window.kill("SIGKILL"));
  await once(window.stdout, "data");
  const pid = window.pid!;
  const start = Number(processIdentity(pid)!.startTime);
  const write = (rows: unknown) =>
    writeFileSync(join(home, "active_sessions.json"), JSON.stringify(rows));
  const row = (conversation: unknown, of = pid, started = start) => ({
    cwd: base,
    pid: of,
    pid_start: started,
    session_id: conversation,
  });
  return { env: { HOME: base }, home, pid, row, start, window, write };
}

it("lists the conversations of running windows, and no row of an ended or another process", async () => {
  const { env, pid, row, start, write } = await setup();
  expect(openConversations(env)).toEqual([]);
  expect(openConversations({})).toEqual([]);
  write([
    ...[row(id(11)), row(id(12)), row(id(13), pid, start - 1), row(id(14), 2 ** 22 + 1)],
    ...[row("../x"), null, 3, {}],
  ]);
  expect(openConversations(env)).toEqual([
    { conversation: id(11), pid },
    { conversation: id(12), pid },
  ]);
  write({});
  expect(openConversations(env)).toEqual([]);
});

it("runs a conversation that a window opened at its launch or later", async () => {
  const { env, row, window, write } = await setup();
  expect([id(11), id(12)].map((one) => grokRunning(env, one))).toEqual([true, false]);
  write([row(id(12))]);
  expect(grokRunning(env, id(12))).toBe(true);
  expect(openedBeside(env, id(11), id(12))).toBe(true);
  expect(openedBeside(env, id(13), id(12))).toBe(false);
  expect(openedBeside(env, id(11), id(13))).toBe(false);
  window.stdin.end();
  await once(window, "exit");
  expect([id(11), id(12)].map((one) => grokRunning(env, one))).toEqual([false, false]);
});

it("reads the conversation of a command line, and finds the saved ones", () => {
  expect(grokConversation(["grok", "--session-id", id(11)])).toBe(id(11));
  expect(grokConversation(["grok", `--resume=${id(12)}`])).toBe(id(12));
  expect(grokConversation(["grok", "agent", "leader"])).toBeNull();
  expect(grokConversation(["grok", "--resume"])).toBeNull();
  const base = scratchDirectory("ck-grok-");
  mkdirSync(join(base, ".grok", "agent-host", "sessions", id(11)), { recursive: true });
  const exists = (env: NodeJS.ProcessEnv) => [id(11), id(12)].map((one) => grokExists(env, one));
  expect(exists({ HOME: base })).toEqual([true, false]);
  expect(exists({ GROK_HOME: join(base, ".grok"), HOME: "/none" })).toEqual([true, false]);
  expect(exists({})).toEqual([null, null]);
  expect(grokHome({ HOME: "relative" })).toBeNull();
});
