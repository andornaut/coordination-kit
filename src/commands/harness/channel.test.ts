import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import {
  ARCHIVE_RECORD,
  claudeFixture,
  RECIPIENT,
  writeRecords,
  writeTranscript,
} from "../../adapters/claude/testFixture.ts";
import {
  wakeFilePath,
  wakeServerPath,
  wakeText,
  writeWakeFile,
} from "../../adapters/shared/wakeFile.ts";
import { readWakeServerStatus, writeWakeServerStatus } from "../../adapters/shared/wakeServer.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Io } from "../../core/cli/io.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { setWorkspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { scratchDirectory, TEST_CLOCK } from "../../core/testFixtures.ts";
import type { Mutable, SessionRecord } from "../../registry/schema.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { storeSend, storeWaiting } from "../../store/messages/service.ts";
import { OPERATOR_ACTOR } from "../../store/sessions/identity.ts";
import { storeJoin, storeSessionRemove } from "../../store/sessions/service.ts";
import { withStore } from "../../store/testStore.ts";
import { storeContext } from "../store/context.ts";
import { wakeServe as serveWakes } from "./channel.ts";

/** A poll interval no test reaches: each test polls by its input. */
const HOUR_MS = 3_600_000;

/** The streams of a process launched by the Claude session `conversation`. */
function io(conversation: string | null = RECIPIENT): Io & { errors: string[] } {
  const errors: string[] = [];
  const env = conversation === null ? {} : { CLAUDE_CODE_SESSION_ID: conversation };
  return { cwd: "/", env, err: (text) => void errors.push(text), errors, out: () => undefined };
}

/** `wake serve` that reads the waiting messages in this process. */
const wakeServe: typeof serveWakes = (caller, root, args, options) =>
  serveWakes(caller, root, args, {
    waiting: (session) => storeWaiting(storeContext(io(), root), session),
    ...options,
  });

/**
 * A channel's input and its notification lines. `poll` sends `notifications/initialized` and a
 * ping in one chunk and returns once the ping reply arrives. The server handles a chunk
 * synchronously, so the drain that the notification starts has finished by then.
 */
function feed(lines: string[] = []) {
  const input = new PassThrough();
  const replies = new Set<unknown>();
  let pings = 0;
  const write = (line: string) => {
    const message = JSON.parse(line) as { id?: unknown };
    if (Object.hasOwn(message, "id")) {
      replies.add(message.id);
    } else {
      lines.push(line);
    }
  };
  const poll = async () => {
    const id = (pings += 1);
    input.write(
      `{"method":"notifications/initialized"}\n${JSON.stringify({ id, jsonrpc: "2.0", method: "ping" })}\n`,
    );
    await vi.waitFor(() => expect(replies.has(id)).toBe(true));
  };
  return { input, lines, poll, write };
}

/** A message from the operator to the coordinator session, and its wake; returns the seq. */
function queue(layout: Layout): number {
  withStore(layout, (store) =>
    sendMessage(store, OPERATOR_ACTOR, {
      body: "Queued.",
      id: randomUUID(),
      to: "game-coordinator",
    }),
  );
  return writeWakeFile(layout, { count: 1, session: "game-coordinator" });
}

describe("wake serve options", () => {
  it("answers the MCP client", async () => {
    const fixture = claudeFixture();
    const input = new PassThrough();
    const lines: string[] = [];
    const done = wakeServe(io(), fixture.layout.root, [], {
      input,
      write: (line) => void lines.push(line),
    });
    input.write("{malformed}\nnull\n[]\n");
    input.write(`${JSON.stringify({ id: 1, jsonrpc: "2.0", method: "ping" })}\n`);
    input.write(`${JSON.stringify({ id: 2, jsonrpc: "2.0", method: "initialize" })}\n`);
    input.end();
    expect(await done).toBe(EXIT_OK);
    expect(lines).toHaveLength(2);
    const [ping, initialize] = lines.map(
      (line) => JSON.parse(line) as { result: { instructions?: string } },
    );
    expect(ping).toEqual({ id: 1, jsonrpc: "2.0", result: {} });
    // The instructions survive /clear, so they name the exact command.
    expect(initialize!.result.instructions).toBe(
      "Each event of this channel is a Coordination Kit wake: run " +
        `\`coordination-kit --root ${fixture.layout.root} msg list\`. Taking a message records ` +
        "delivery, not handling.",
    );
  });

  it("refuses a plain shell, a Codex session and a noncanonical conversation", async () => {
    const fixture = claudeFixture();
    const streams = { input: new PassThrough(), write: () => undefined };
    const codex = { ...io(null), env: { CODEX_THREAD_ID: RECIPIENT } };
    for (const caller of [io(null), codex, io(RECIPIENT.toUpperCase().replace("0", "A"))]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await wakeServe(caller, fixture.layout.root, [], streams)).toBe(EXIT_REFUSED);
      expect(caller.errors.join("")).toBe(
        "coordination-kit: wake serve runs only as the wake server a Claude Code session starts, " +
          "not from a plain shell (session-required)\n",
      );
    }
  });

  it("keeps a queued wake through a paused channel restart and announces it once after clear", async () => {
    const { layout } = claudeFixture();
    await setWorkspaceWakePaused(layout, true);
    const seq = queue(layout);
    const lines: string[] = [];
    const start = () => {
      const { input, poll, write } = feed(lines);
      const done = wakeServe(io(), layout.root, [], { input, pollMs: HOUR_MS, write });
      return { done, input, poll };
    };
    const first = start();
    await first.poll();
    first.input.end();
    expect(await first.done).toBe(EXIT_OK);
    expect(lines).toEqual([]);

    const restarted = start();
    try {
      await restarted.poll();
      await restarted.poll();
      expect(lines).toEqual([]);
      await setWorkspaceWakePaused(layout, false);
      await vi.waitFor(async () => {
        await restarted.poll();
        expect(lines).toHaveLength(1);
      });
      await restarted.poll();
    } finally {
      restarted.input.end();
      expect(await restarted.done).toBe(EXIT_OK);
    }
    expect(lines.map((line) => JSON.parse(line).params)).toEqual([
      {
        content: wakeText(`coordination-kit --root ${layout.root} msg list`, [
          "coordination-kit/operator",
        ]),
        meta: { kind: "wake", seq: String(seq) },
      },
    ]);
  });

  it("has an archived session stopped, and again only after that stop gave up", async () => {
    const { base, layout } = claudeFixture();
    const caller = io();
    caller.env.CLAUDE_CONFIG_DIR = join(base, "claude");
    const { input, write } = feed();
    const stops: string[] = [];
    let now = Date.parse("2099-01-02T00:00:00Z");
    let polls = 0;
    const done = wakeServe(caller, layout.root, [], {
      input,
      now: () => {
        polls += 1;
        return now;
      },
      pollMs: 5,
      stop: (name) => void stops.push(name),
      write,
    });
    const morePolls = async () => {
      const from = polls;
      await vi.waitFor(() => expect(polls).toBeGreaterThan(from + 3));
    };
    try {
      await morePolls();
      expect(stops).toEqual([]);
      writeRecords(join(base, "claude", "projects", "project"), RECIPIENT, [ARCHIVE_RECORD]);
      await vi.waitFor(() => expect(stops).toEqual(["game-coordinator"]));
      await morePolls();
      expect(stops).toHaveLength(1);
      now += 11 * 60_000;
      await vi.waitFor(() => expect(stops).toHaveLength(2));
    } finally {
      input.end();
      expect(await done).toBe(EXIT_OK);
    }
  });

  it("reads as running and announces the next wake once after a removal and a join between polls", async () => {
    const { layout } = claudeFixture();
    queue(layout);
    const name = "game-coordinator";
    const address = readRegistry(layout).sessions.find((session) => session.name === name)!.address;
    const context = storeContext(io(), layout.root);
    const { input, lines, poll, write } = feed();
    const done = wakeServe(io(), layout.root, [], { input, pollMs: HOUR_MS, write });
    try {
      await vi.waitFor(async () => {
        await poll();
        expect(lines).toHaveLength(1);
      });
      await storeSessionRemove(context);
      await storeJoin(context, { address, version: "0.0.0" });
      expect(readRegistry(layout).sessions.map((session) => session.name)).toContain(name);
      // The new session's wake file starts at seq 1 again, below the seq already announced.
      expect(writeWakeFile(layout, { count: 1, session: name })).toBe(1);
      await vi.waitFor(async () => {
        await poll();
        expect(lines).toHaveLength(2);
      });
      await poll();
      expect(lines).toHaveLength(2);
      expect(readWakeServerStatus(layout, name)?.pid).toBe(process.pid);
    } finally {
      input.end();
      expect(await done).toBe(EXIT_OK);
    }
  });

  it("announces seq 0 once at a start without a wake file while a message waits", async () => {
    const { layout } = claudeFixture();
    withStore(layout, (store) =>
      sendMessage(store, OPERATOR_ACTOR, {
        body: "First.",
        id: randomUUID(),
        to: "game-coordinator",
      }),
    );
    const { input, lines, poll, write } = feed();
    const done = wakeServe(io(), layout.root, [], { input, pollMs: HOUR_MS, write });
    try {
      await vi.waitFor(async () => {
        await poll();
        expect(lines).toHaveLength(1);
      });
      await poll();
      expect(lines).toHaveLength(1);
      // A wake file's seq 1 is still announced.
      writeWakeFile(layout, { count: 2, session: "game-coordinator" });
      await vi.waitFor(async () => {
        await poll();
        expect(lines.map((line) => JSON.parse(line).params.meta.seq)).toEqual(["0", "1"]);
      });
    } finally {
      input.end();
      expect(await done).toBe(EXIT_OK);
    }
  });

  it("announces one wake for a message sent once its status is written", async () => {
    const { layout } = claudeFixture();
    const { input, lines, poll, write } = feed();
    const done = wakeServe(io(), layout.root, [], { input, pollMs: HOUR_MS, write });
    try {
      await vi.waitFor(() =>
        expect(readWakeServerStatus(layout, "game-coordinator")?.pid).toBe(process.pid),
      );
      const sent = await storeSend(storeContext(io(null), layout.root), {
        body: "First.",
        to: "game-coordinator",
      });
      expect(sent.wake.status).toBe("accepted");
      await vi.waitFor(async () => {
        await poll();
        expect(lines).toHaveLength(1);
      });
      await poll();
      expect(lines.map((line) => JSON.parse(line).params.meta.seq)).toEqual(["1"]);
    } finally {
      input.end();
      expect(await done).toBe(EXIT_OK);
    }
  });

  it("keeps a replaced server's seen only for the same session record", async () => {
    const { layout } = claudeFixture();
    queue(layout);
    const name = "game-coordinator";
    const { joinedAt } = readRegistry(layout).sessions.find((session) => session.name === name)!;
    const replaced = async (recordJoinedAt: string) => {
      const state = {
        conversation: RECIPIENT,
        initialized: true,
        joinedAt: recordJoinedAt,
        seen: 3,
        session: name,
      };
      const caller = io();
      const { input, lines, poll, write } = feed();
      const done = wakeServe(
        { ...caller, env: { ...caller.env, COORDINATION_KIT_WAKE_STATE: JSON.stringify(state) } },
        layout.root,
        [],
        { input, pollMs: HOUR_MS, write },
      );
      await setTimeout(200);
      await poll();
      await poll();
      input.end();
      expect(await done).toBe(EXIT_OK);
      return lines.map((line) => JSON.parse(line).params.meta.seq as string);
    };
    // The same record: its seq 1 was announced before the replacement.
    expect(await replaced(joinedAt)).toEqual([]);
    // A removal and a join under the same name: the start check announces the new file's seq 1.
    expect(await replaced("2000-01-01T00:00:00.000Z")).toEqual(["1"]);
  });

  it("emits one wake notification per seq increase and nothing else", async () => {
    const fixture = claudeFixture();
    const { input, lines, poll: drain, write } = feed();
    const done = wakeServe(io(), fixture.layout.root, [], { input, pollMs: HOUR_MS, write });
    const poll = async (count: number) => {
      await drain();
      expect(lines).toHaveLength(count);
      // A second drain proves nothing more is emitted for the same seq.
      await drain();
      expect(lines).toHaveLength(count);
    };
    const announced = (count: number) =>
      vi.waitFor(async () => {
        await drain();
        expect(lines).toHaveLength(count);
      });
    try {
      await poll(0);
      queue(fixture.layout);
      // The start check reads the store first.
      await announced(1);
      await poll(1);
      queue(fixture.layout);
      queue(fixture.layout);
      await announced(2);
      await poll(2);
      writeFileSync(wakeFilePath(fixture.layout, "game-coordinator"), '{"schema":2,"seq":');
      await poll(2);
    } finally {
      input.end();
      expect(await done).toBe(EXIT_OK);
    }
    const content = (count: number) =>
      wakeText(
        `coordination-kit --root ${fixture.layout.root} msg list`,
        Array.from({ length: count }, () => "coordination-kit/operator"),
      );
    expect(lines.map((line) => JSON.parse(line).params)).toEqual([
      {
        content: content(1),
        meta: { kind: "wake", seq: "1" },
      },
      {
        content: content(3),
        meta: { kind: "wake", seq: "3" },
      },
    ]);
  });
});

describe("wake serve --hold-in", () => {
  /** A server with a wake for its session, whose parent works in `parent.directory`. */
  async function hold(directory: string | null, ...holds: string[]) {
    const { layout } = claudeFixture();
    const parent = { directory, reads: 0 };
    const { input, lines, poll, write } = feed();
    const args = holds.flatMap((path) => ["--hold-in", path]);
    const done = wakeServe(io(), layout.root, args, {
      input,
      parentDirectory: () => {
        parent.reads += 1;
        return parent.directory;
      },
      pollMs: HOUR_MS,
      write,
    });
    await poll();
    const stop = async () => {
      input.end();
      expect(await done).toBe(EXIT_OK);
    };
    /** Poll until the server has asked for the directory, so a wake is held. */
    const asked = () =>
      vi.waitFor(async () => {
        await poll();
        expect(parent.reads).toBeGreaterThan(0);
      });
    const leave = () => {
      parent.directory = "/";
    };
    return { asked, layout, leave, lines, parent, poll, stop };
  }

  it("holds a wake while the parent is in a directory and sends the latest once it left", async () => {
    const base = realpathSync(scratchDirectory("coordination-kit-hold-"));
    const link = join(scratchDirectory("coordination-kit-hold-"), "link");
    symlinkSync(base, link);
    const { asked, layout, leave, lines, parent, stop } = await hold(base, "/nonexistent", link);
    try {
      await setTimeout(100);
      // Without a wake the directory does not matter.
      expect(parent.reads).toBe(0);
      queue(layout);
      await asked();
      // The timer asks again without any message from the client.
      const { reads } = parent;
      await vi.waitFor(() => expect(parent.reads).toBeGreaterThan(reads + 1), { timeout: 2000 });
      expect(lines).toEqual([]);
      const latest = queue(layout);
      leave();
      // Only the hold's timer can send it: the poll is an hour away.
      await vi.waitFor(() => expect(lines).toHaveLength(1), { timeout: 2000 });
      expect(JSON.parse(lines[0]!).params.meta.seq).toBe(String(latest));
    } finally {
      await stop();
    }
  });

  it("never sends a wake while the parent's directory is unknown", async () => {
    const { asked, layout, lines, stop } = await hold(null, "/nonexistent");
    queue(layout);
    await asked();
    await setTimeout(600);
    await stop();
    expect(lines).toEqual([]);
  });

  it("does not ask for the directory without the option, and refuses a relative one", async () => {
    const { layout, lines, parent, poll, stop } = await hold(null);
    queue(layout);
    await vi.waitFor(async () => {
      await poll();
      expect(lines).toHaveLength(1);
    });
    await stop();
    expect(parent.reads).toBe(0);
    const caller = io();
    expect(await wakeServe(caller, layout.root, ["--hold-in", "project"])).toBe(EXIT_USAGE);
    expect(caller.errors.join("")).toContain("--hold-in must be an absolute path");
  });
});

describe("wake serve session", () => {
  const SESSION = "game-coordinator";
  const NEXT = "00000000-0000-4000-8000-0000000000f1";
  const OLDER = "00000000-0000-4000-8000-0000000000f3";

  /** A server launched by `launch` with the coordinator session's conversation set by `change`. */
  async function launch(launchId: string, change?: (session: Mutable<SessionRecord>) => void) {
    const fixture = claudeFixture();
    if (change !== undefined) {
      updateRegistry(TEST_CLOCK, fixture.layout, 1, (draft) => {
        change(draft.sessions.find(({ name }) => name === SESSION)!);
      });
    }
    const { input, lines, poll, write } = feed();
    const done = wakeServe(io(launchId), fixture.layout.root, [], {
      input,
      now: () => 0,
      pollMs: HOUR_MS,
      write,
    });
    const stop = async () => {
      input.end();
      expect(await done).toBe(EXIT_OK);
    };
    return { layout: fixture.layout, lines, poll, stop };
  }

  it("writes its status file keyed by the session that has the launch conversation", async () => {
    const served = await launch(RECIPIENT);
    try {
      await served.poll();
      expect(readWakeServerStatus(served.layout, SESSION)).toMatchObject({
        conversation: RECIPIENT,
        address: "game-coordinator",
        pid: process.pid,
        schema: 4,
        session: SESSION,
        startedAt: new Date(0).toISOString(),
      });
      expect(existsSync(wakeServerPath(served.layout, "archie-tech"))).toBe(false);
    } finally {
      await served.stop();
    }
  });

  it("follows the session after /clear moved it to a new conversation", async () => {
    const served = await launch(RECIPIENT, (session) => {
      session.conversation = NEXT;
      session.clearedFrom = [RECIPIENT];
    });
    try {
      await served.poll();
      expect(readWakeServerStatus(served.layout, SESSION)).toMatchObject({ conversation: NEXT });
      queue(served.layout);
      await vi.waitFor(async () => {
        await served.poll();
        expect(served.lines).toHaveLength(1);
      });
    } finally {
      await served.stop();
    }
  });

  it("keeps its session after the launch conversation left the /clear chain", async () => {
    const LATER = "00000000-0000-4000-8000-0000000000f2";
    const served = await launch(RECIPIENT, (session) => {
      session.conversation = NEXT;
      session.clearedFrom = [RECIPIENT];
    });
    try {
      await served.poll();
      updateRegistry(TEST_CLOCK, served.layout, 2, (draft) => {
        const session = draft.sessions.find(({ name }) => name === SESSION)!;
        session.conversation = LATER;
        session.clearedFrom = [NEXT];
      });
      queue(served.layout);
      await vi.waitFor(async () => {
        await served.poll();
        expect(served.lines).toHaveLength(1);
      });
    } finally {
      await served.stop();
    }
  });

  it("finds its session through two clears that no command recorded yet", async () => {
    const LATER = "00000000-0000-4000-8000-0000000000f2";
    const fixture = claudeFixture();
    writeTranscript(join(fixture.base, "claude", "projects", "p"), LATER, [NEXT, RECIPIENT]);
    const { input, lines, poll, write } = feed();
    const env = { CLAUDE_CODE_SESSION_ID: LATER, CLAUDE_CONFIG_DIR: join(fixture.base, "claude") };
    const done = wakeServe({ ...io(LATER), env }, fixture.layout.root, [], {
      input,
      now: () => 0,
      pollMs: HOUR_MS,
      write,
    });
    queue(fixture.layout);
    await vi.waitFor(async () => {
      await poll();
      expect(lines).toHaveLength(1);
    });
    input.end();
    expect(await done).toBe(EXIT_OK);
  });

  it("waits while another process serves the session, then takes over", async () => {
    const served = await launch(RECIPIENT);
    const dir = mkdtempSync(join(tmpdir(), "ck-other-server-"));
    const entry = join(dir, "cli.mjs");
    writeFileSync(entry, "setInterval(() => {}, 1000);\n");
    const argv = [process.execPath, entry, "--root", served.layout.root, "wake", "serve"];
    const other = spawn(argv[0]!, argv.slice(1), { stdio: "ignore" });
    try {
      await once(other, "spawn");
      const status = {
        argv,
        conversation: OLDER,
        address: SESSION,
        distSha256: "",
        pid: other.pid!,
        schema: 4 as const,
        session: SESSION,
        startedAt: new Date(0).toISOString(),
        version: "",
      };
      writeWakeServerStatus(served.layout, status);
      queue(served.layout);
      await served.poll();
      expect(served.lines).toEqual([]);
      expect(readWakeServerStatus(served.layout, SESSION)).toEqual(status);
      other.kill("SIGKILL");
      await once(other, "exit");
      await vi.waitFor(async () => {
        await served.poll();
        expect(served.lines).toHaveLength(1);
      });
      expect(readWakeServerStatus(served.layout, SESSION)).toMatchObject({ pid: process.pid });
    } finally {
      other.kill("SIGKILL");
      rmSync(dir, { force: true, recursive: true });
      await served.stop();
    }
  });

  it("waits while another server's status is unknown", async () => {
    const served = await launch(RECIPIENT);
    try {
      writeFileSync(wakeServerPath(served.layout, SESSION), "{");
      queue(served.layout);
      await served.poll();
      await served.poll();
      expect(served.lines).toEqual([]);
      expect(readWakeServerStatus(served.layout, SESSION)).toBeNull();
    } finally {
      await served.stop();
    }
  });

  it("serves nothing until a session has the launch conversation, then finds it", async () => {
    const served = await launch(NEXT);
    try {
      queue(served.layout);
      await served.poll();
      expect(served.lines).toEqual([]);
      expect(existsSync(wakeServerPath(served.layout, SESSION))).toBe(false);
      updateRegistry(TEST_CLOCK, served.layout, 1, (draft) => {
        draft.sessions.find(({ name }) => name === SESSION)!.conversation = NEXT;
      });
      await vi.waitFor(async () => {
        await served.poll();
        expect(served.lines).toHaveLength(1);
      });
      expect(readWakeServerStatus(served.layout, SESSION)).toMatchObject({ conversation: NEXT });
    } finally {
      await served.stop();
    }
  });
});
