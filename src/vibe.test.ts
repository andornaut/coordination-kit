import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { readLines } from "../extensions/pi-roam/service.ts";
import { scratchDirectory } from "./core/testFixtures.ts";

const RELAY = fileURLToPath(new URL("vibe.ts", import.meta.url));
const OWN = "00000000-0000-4000-8000-0000000000e1";
const CLEARED = "00000000-0000-4000-8000-0000000000e2";
const OTHER = "00000000-0000-4000-8000-0000000000e3";
const ENQUEUE = "session/turn/enqueue";

// An app server that records each line and answers requests as Vibe's does, or as `MODE` says.
const SERVER = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const { MODE } = process.env;
appendFileSync("started", JSON.stringify(process.argv.slice(2)) + "\\n");
if (MODE === "option" && process.argv.length > 2) { process.exit(2); }
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
if (MODE === "echo") {
  process.stdin.pipe(process.stdout);
} else {
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    appendFileSync("lines", line + "\\n");
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") {
      say({ id, result: { serverInfo: {}, protocolVersion: MODE === "protocol" ? 2 : 1 } });
    } else if (params?.hold) {
      setTimeout(() => say({ id, result: { state: { session: { id: params.sessionId } } } }), 300);
    } else if (MODE === "refuse" && method === "${ENQUEUE}") {
      say({ id, error: { code: "conflict", message: "no" } });
    } else if (params?.fails) {
      say({ id, error: { code: "conflict", message: "open elsewhere" } });
    } else if (id !== undefined) {
      say({ id, result: { state: { session: { id: params?.to ?? params?.sessionId } } } });
    }
  });
  input.on("close", () => process.exit(MODE === "code" ? 7 : 0));
}
`;

async function relay(mode = "", title?: string) {
  const cwd = scratchDirectory("coordination-kit-vibe-");
  const server = join(cwd, "server.mjs");
  writeFileSync(server, SERVER, { mode: 0o755 });
  const path = join(cwd, "s.sock");
  const sockets = new Set<Socket>();
  const subscribed: string[][] = [];
  const service = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    readLines(socket, ({ subscribe }) =>
      subscribed.push((subscribe as { command: string[] }).command),
    );
    socket.write('{"protocols":[1],"service":"coordination-kit","version":"0.0.0"}\n');
  });
  await new Promise<void>((done) => {
    service.listen(path, done);
  });
  const child = spawn(
    process.execPath,
    [RELAY, cwd, server, OWN, ...(title === undefined ? [] : [title])],
    { cwd, env: { ...process.env, COORDINATION_KIT_SERVICE_SOCKET: path, MODE: mode } },
  );
  onTestFinished(() => {
    child.kill("SIGKILL");
    service.close();
  });
  const output: Buffer[] = [];
  let errors = "";
  child.stdout.on("data", (bytes: Buffer) => output.push(bytes));
  child.stderr.on("data", (bytes: Buffer) => (errors += bytes.toString()));
  const ended = new Promise<number | null>((done) => {
    child.on("close", done);
  });
  let id = 0;
  const read = (file: string): Record<string, unknown>[] =>
    existsSync(join(cwd, file))
      ? readFileSync(join(cwd, file), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  return {
    child,
    ended,
    errors: () => errors,
    output: () => Buffer.concat(output),
    started: () => read("started"),
    /** The requests that the relay made itself. */
    added: () =>
      read("lines")
        .filter((line) => typeof line.id === "string")
        .map(({ method, params }) => ({ method, ...(params as object) })),
    lines: () => read("lines"),
    notify: (text: string) => {
      for (const socket of sockets) {
        socket.write(`${JSON.stringify({ seq: 1, text })}\n`);
      }
    },
    /** Send a request of the window, and wait for its answer unless it HOLDS. */
    ask: async (method: string, params: object = {}) => {
      id += 1;
      const own = id;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: own, method, params })}\n`);
      if (!("hold" in params)) {
        await vi.waitFor(() => expect(Buffer.concat(output).toString()).toContain(`"id":${own},`));
      }
    },
    subscribed,
    connections: () => sockets.size,
  };
}

const text = (notice: string) => [{ content: [{ text: notice, type: "text" }], role: "user" }];

/** A relay whose window opened the session, connected to the wake service. */
async function opened(mode = "", title?: string) {
  const found = await relay(mode, title);
  await found.ask("initialize");
  await found.ask("session/start", { sessionId: OWN });
  await vi.waitFor(() => expect(found.subscribed).toHaveLength(1));
  return found;
}

describe("the relay of a Vibe session", () => {
  it("passes bytes on unchanged, also large, cut and broken lines", async () => {
    const { child, ended, errors, output, started } = await relay("echo");
    const sent = Buffer.concat([
      Buffer.from(`{"jsonrpc":"2.0","method":"x","params":"${"é".repeat(2_000_000)}"}\n`),
      Buffer.from('not JSON\n{"half":\n'),
      Buffer.from([0xff, 0xfe, 0x0a, 0x7b]),
    ]);
    child.stdin.end(sent);
    expect(await ended).toBe(0);
    expect(output().equals(sent)).toBe(true);
    expect(errors()).toBe("");
    expect(started()).toEqual([["--cli-plugins"]]);
  });

  it("connects once the session is open, and gives it each notice as a message of the kit", async () => {
    const found = await relay();
    await found.ask("initialize");
    await found.ask("setup/status");
    expect(found.connections()).toBe(0);
    await found.ask("session/start", { sessionId: OWN });
    await vi.waitFor(() => expect(found.subscribed).toHaveLength(1));
    expect(found.subscribed[0]!.slice(2)).toEqual([
      ...["--workspace", expect.any(String), "wake", "next", "--harness", "vibe"],
      ...["--conversation", OWN, "--client", String(found.child.pid)],
    ]);
    found.notify("one");
    await vi.waitFor(() =>
      expect(found.added()).toEqual([
        {
          entries: text("one"),
          method: ENQUEUE,
          report: true,
          sender: { sessionId: "coordination-kit", title: "Coordination Kit" },
          sessionId: OWN,
        },
      ]),
    );
    found.child.stdin.end();
    expect(await found.ended).toBe(0);
    expect(found.errors()).toBe("");
  });

  it("names a new conversation once", async () => {
    const found = await opened("", "ada");
    await found.ask("session/history/clear", { sessionId: OWN, to: CLEARED });
    await found.ask("session/resume", { sessionId: OWN });
    expect(found.added()).toEqual([{ method: "session/rename", sessionId: OWN, title: "ada" }]);
  });

  it("follows a /clear, and is disconnected while the window shows another conversation", async () => {
    const found = await opened();
    await found.ask("session/history/clear", { sessionId: OWN, to: CLEARED });
    found.notify("cleared");
    await vi.waitFor(() =>
      expect(found.added()).toMatchObject([{ entries: text("cleared"), sessionId: CLEARED }]),
    );
    await found.ask("session/read", { sessionId: OTHER });
    await found.ask("session/resume", { fails: true, sessionId: OTHER });
    expect(found.connections()).toBe(1);
    await found.ask("session/resume", { sessionId: OTHER });
    await found.ask("session/history/clear", { sessionId: OTHER, to: OTHER.replace("e3", "e4") });
    await vi.waitFor(() => expect(found.connections()).toBe(0));
    await found.ask("session/resume", { sessionId: CLEARED });
    await vi.waitFor(() => expect(found.subscribed).toHaveLength(2));
    found.notify("back");
    await vi.waitFor(() =>
      expect(found.added()).toMatchObject([{}, { entries: text("back"), sessionId: CLEARED }]),
    );
  });

  it("holds a notice while the window opens another conversation or is within a line", async () => {
    const found = await opened();
    await found.ask("session/resume", { hold: true, sessionId: OTHER });
    await vi.waitFor(() => expect(found.lines()).toHaveLength(3));
    found.notify("held");
    await vi.waitFor(() => expect(found.connections()).toBe(0));
    expect(found.added()).toEqual([]);
    await found.ask("session/resume", { sessionId: OWN });
    await vi.waitFor(() => expect(found.subscribed).toHaveLength(2));
    found.child.stdin.write('{"jsonrpc":"2.0",');
    await new Promise((done) => {
      setTimeout(done, 100);
    });
    found.notify("between");
    await new Promise((done) => {
      setTimeout(done, 100);
    });
    found.child.stdin.write('"id":99,"method":"x"}\n');
    await vi.waitFor(() => expect(found.added()).toMatchObject([{ entries: text("between") }]));
    expect(found.lines().at(-2)).toMatchObject({ id: 99 });
  });

  it.each([
    ["an unknown protocol", "protocol", 0],
    ["a refused notice", "refuse", 1],
  ])("ends the wakes after %s and goes on passing bytes", async (_what, mode, added) => {
    const found = await relay(mode);
    await found.ask("initialize");
    await found.ask("session/start", { sessionId: OWN });
    if (mode === "refuse") {
      await vi.waitFor(() => expect(found.subscribed).toHaveLength(1));
      found.notify("one");
      await vi.waitFor(() => expect(found.connections()).toBe(0));
    }
    await found.ask("session/resume", { sessionId: OWN });
    expect(found.added()).toHaveLength(added);
    expect(found.subscribed).toHaveLength(added);
    expect(found.errors()).toBe("");
  });

  it("ends the wakes after a line that it cannot read", async () => {
    const found = await opened();
    found.child.stdin.write("[\n");
    await vi.waitFor(() => expect(found.connections()).toBe(0));
  });

  it("starts a server that refuses the option again without it, and repeats the input", async () => {
    const found = await opened("option");
    expect(found.started()).toEqual([["--cli-plugins"], []]);
    expect(found.lines()).toHaveLength(2);
  });

  it("outlives the signals that end a window, and ends with the server's exit code", async () => {
    const found = await opened("code");
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
      found.child.kill(signal);
    }
    await found.ask("session/read", { sessionId: OWN });
    found.child.stdin.end();
    expect(await found.ended).toBe(7);
  });
});
