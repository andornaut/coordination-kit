import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { channelResolution, readChannelStatus } from "../../adapters/claude/channelStatus.ts";
import { claudeFixture, RECIPIENT } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath, wakeText, writeWakeFile } from "../../adapters/claude/wakeFile.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Io } from "../../core/cli/io.ts";
import { setWorkspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { resolveConversation } from "../../registry/resolve.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { wakeServe } from "./channel.ts";

/** The streams of a process launched by the Claude session `conversation`. */
function io(conversation: string | null = RECIPIENT): Io & { errors: string[] } {
  const errors: string[] = [];
  const env = conversation === null ? {} : { CLAUDE_CODE_SESSION_ID: conversation };
  return { cwd: "/", env, err: (text) => void errors.push(text), errors, out: () => undefined };
}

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

describe("wake serve options", () => {
  it("serves the Claude recipient while the global default is Codex", async () => {
    const fixture = claudeFixture();
    updateRegistry(TEST_CLOCK, fixture.layout, 1, (draft) => {
      draft.harness = "codex";
      draft.roles["game-coordinator"]!.harness = "claude";
    });
    const input = new PassThrough();
    const lines: string[] = [];
    const done = wakeServe(io(), fixture.layout.root, [], {
      input,
      write: (line) => void lines.push(line),
    });
    input.write(`${JSON.stringify({ id: 1, jsonrpc: "2.0", method: "ping" })}\n`);
    input.end();
    expect(await done).toBe(EXIT_OK);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { id: 1, jsonrpc: "2.0", result: {} },
    ]);
  });

  it("refuses a plain shell, a Codex session and a noncanonical conversation", async () => {
    const fixture = claudeFixture();
    const streams = { input: new PassThrough(), write: () => undefined };
    const codex = { ...io(null), env: { CODEX_THREAD_ID: RECIPIENT } };
    for (const caller of [io(null), codex, io(RECIPIENT.toUpperCase().replace("0", "A"))]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await wakeServe(caller, fixture.layout.root, [], streams)).toBe(EXIT_REFUSED);
      expect(caller.errors.join("")).toBe('{"error":"session-required"}\n');
    }
  });

  it("rejects retired and unknown options and a zero poll interval", async () => {
    const fixture = claudeFixture();
    const streams = { input: new PassThrough(), write: () => undefined };
    for (const args of [
      ["--conversation", RECIPIENT],
      ["--app", "archies-dog-walks"],
      ["--game", "archies-dog-walks"],
      ["--state-dir", join(fixture.base, "unblock")],
      ["--poll-seconds", "0"],
      ["--unknown"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await wakeServe(io(), fixture.layout.root, args, streams), args.join(" ")).toBe(
        EXIT_USAGE,
      );
    }
  });

  it("keeps a queued wake through a paused channel restart and announces it once after clear", async () => {
    const { layout } = claudeFixture();
    const role = "game-coordinator";
    await setWorkspaceWakePaused(layout, true);
    const seq = writeWakeFile(layout, { count: 1, role });
    const lines: string[] = [];
    const start = () => {
      const { input, poll, write } = feed(lines);
      const done = wakeServe(io(), layout.root, ["--poll-seconds", "3600"], { input, write });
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
      await restarted.poll();
      expect(lines).toHaveLength(1);
      await restarted.poll();
    } finally {
      restarted.input.end();
      expect(await restarted.done).toBe(EXIT_OK);
    }
    expect(lines.map((line) => JSON.parse(line).params)).toEqual([
      { content: wakeText(role), meta: { kind: "wake", seq: String(seq) } },
    ]);
  });

  it("emits one wake notification per seq increase and nothing else", async () => {
    const fixture = claudeFixture();
    const { input, lines, poll: drain, write } = feed();
    const done = wakeServe(io(), fixture.layout.root, ["--poll-seconds", "3600"], { input, write });
    const poll = async (count: number) => {
      await drain();
      expect(lines).toHaveLength(count);
      // A second drain proves nothing more is emitted for the same seq.
      await drain();
      expect(lines).toHaveLength(count);
    };
    const wake = { count: 2, role: "game-coordinator" };
    try {
      await poll(0);
      writeWakeFile(fixture.layout, wake);
      await poll(1);
      writeWakeFile(fixture.layout, wake);
      writeWakeFile(fixture.layout, { ...wake, count: 4 });
      await poll(2);
      writeFileSync(wakeFilePath(fixture.layout, wake.role), '{"schema":1,"seq":');
      await poll(2);
    } finally {
      input.end();
      expect(await done).toBe(EXIT_OK);
    }
    const content = wakeText("game-coordinator");
    expect(lines.map((line) => JSON.parse(line).params)).toEqual([
      {
        content,
        meta: { kind: "wake", seq: "1" },
      },
      {
        content,
        meta: { kind: "wake", seq: "3" },
      },
    ]);
  });

  it("keys its status file by role, so it is still found after a /clear rebind", async () => {
    const fixture = claudeFixture();
    const input = new PassThrough();
    const done = wakeServe(io(), fixture.layout.root, [], {
      input,
      write: () => undefined,
    });
    input.end();
    expect(await done).toBe(EXIT_OK);
    expect(readChannelStatus(fixture.layout, "game-coordinator")).toMatchObject({
      conversation: RECIPIENT,
      pid: process.pid,
      role: "game-coordinator",
      schema: 2,
    });
    updateRegistry(TEST_CLOCK, fixture.layout, 1, (draft) => {
      draft.roles["game-coordinator"]!.conversations.claude =
        "00000000-0000-4000-8000-0000000000f1";
    });
    // Status files are keyed by role, not by conversation. This channel ended before the
    // rebind, so its file still names the earlier binding.
    const registry = readRegistry(fixture.layout);
    const resolve = (role: string) =>
      channelResolution(fixture.layout, role, resolveConversation(registry, role));
    expect(resolve("archies-dog-walks/tech")).toEqual({ state: "missing" });
    expect(resolve("game-coordinator")).toMatchObject({
      state: "stale",
      status: { conversation: RECIPIENT, pid: process.pid },
    });
  });
});

describe("wake serve launched with a rotated conversation", () => {
  const OLD = RECIPIENT;
  const id = (n: number) => `00000000-0000-4000-8000-0000000000${n.toString(16).padStart(2, "0")}`;
  const ROLE = "game-coordinator";
  /** The role's channel status file without a configured state root. */
  const statusFile = (layout: { readonly varDir: string }) =>
    join(layout.varDir, "channel", "roles", `${ROLE}.json`);

  /** `[id, predecessor, via]`, with the project directory name, else `-home-user-project`. */
  type Link = readonly [string, string, string] | readonly [string, string, string, string];

  /** A projects directory with OLD's transcript and each link's header in its project. */
  function transcripts(links: readonly Link[]): {
    readonly dir: string;
    add(link: Link): void;
  } {
    const dir = mkdtempSync(join(tmpdir(), "ck-channel-lineage-"));
    const project = join(dir, "-home-user-project");
    mkdirSync(project);
    mkdirSync(join(dir, "-home-user-other"));
    const user = JSON.stringify({ message: { content: "hi", role: "user" }, type: "user" });
    writeFileSync(join(project, `${OLD}.jsonl`), `${user}\n`);
    const add = ([session, from, via, name = "-home-user-project"]: Link) => {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(
        join(dir, name, `${session}.jsonl`),
        `${JSON.stringify({
          sessionId: session,
          sessions: [{ id: from, type: "claude_code_session", via }],
          type: "derived-from",
        })}\n${user}\n`,
      );
    };
    links.forEach(add);
    return { add, dir };
  }

  async function launch(bound: string, projectsDir: string, now: () => number = () => 0) {
    const fixture = claudeFixture();
    updateRegistry(TEST_CLOCK, fixture.layout, 1, (draft) => {
      draft.roles[ROLE]!.conversations.claude = bound;
    });
    const { input, lines, poll, write } = feed();
    const done = wakeServe(io(OLD), fixture.layout.root, ["--poll-seconds", "3600"], {
      input,
      now,
      projectsDir,
      write,
    });
    const stop = async () => {
      input.end();
      expect(await done).toBe(EXIT_OK);
    };
    return { layout: fixture.layout, lines, poll, stop };
  }

  it.each([
    ["one /clear", [[id(0xe1), OLD, "clear"]], id(0xe1)],
    [
      "two /clear steps",
      [
        [id(0xe1), OLD, "clear"],
        [id(0xe2), id(0xe1), "clear"],
      ],
      id(0xe2),
    ],
    [
      "two /clear steps across project directories",
      [
        [id(0xe1), OLD, "clear", "-home-user-other"],
        [id(0xe2), id(0xe1), "clear", "-home-user-link"],
      ],
      id(0xe2),
    ],
  ] as const)("follows %s to the role's current binding", async (_, links, bound) => {
    const { dir } = transcripts(links);
    const served = await launch(bound, dir);
    try {
      await served.poll();
      expect(readChannelStatus(served.layout, ROLE)).toMatchObject({
        conversation: bound,
        role: ROLE,
      });
      writeWakeFile(served.layout, { count: 2, role: ROLE });
      await served.poll();
      expect(served.lines).toHaveLength(1);
    } finally {
      await served.stop();
    }
  });

  it.each([
    [
      "two cleared descendants",
      [
        [id(0xe1), OLD, "clear"],
        [id(0xe3), OLD, "clear"],
      ],
    ],
    [
      "two cleared descendants in different project directories",
      [
        [id(0xe1), OLD, "clear", "-home-user-other"],
        [id(0xe3), OLD, "clear", "-home-user-link"],
      ],
    ],
    ["a fork", [[id(0xe1), OLD, "fork"]]],
  ] as const)("stays unresolved for %s", async (_, links) => {
    const { dir } = transcripts(links);
    const served = await launch(id(0xe1), dir);
    try {
      writeWakeFile(served.layout, { count: 1, role: ROLE });
      await served.poll();
      await served.poll();
      expect(served.lines).toEqual([]);
      expect(existsSync(statusFile(served.layout))).toBe(false);
    } finally {
      await served.stop();
    }
  });

  it("keeps its last proven status after an unrelated registry replacement", async () => {
    const { dir } = transcripts([
      [id(0xe1), OLD, "clear"],
      [id(0xe2), id(0xe1), "resume"],
    ]);
    let clock = 1_000_000;
    const served = await launch(id(0xe1), dir, () => clock);
    try {
      const first = readChannelStatus(served.layout, ROLE);
      expect(first).toMatchObject({ conversation: id(0xe1) });
      updateRegistry(TEST_CLOCK, served.layout, 2, (draft) => {
        draft.roles[ROLE]!.conversations.claude = id(0xe2);
      });
      clock += 60_000;
      await served.poll();
      expect(readChannelStatus(served.layout, ROLE)).toEqual(first);
    } finally {
      await served.stop();
    }
  });

  it("advances the status file once the registry replacement has verified /clear lineage", async () => {
    const lineage = transcripts([[id(0xe1), OLD, "clear"]]);
    let clock = 1_000_000;
    const served = await launch(id(0xe1), lineage.dir, () => clock);
    try {
      await served.poll();
      const first = readChannelStatus(served.layout, ROLE);
      expect(first).toMatchObject({ conversation: id(0xe1) });
      updateRegistry(TEST_CLOCK, served.layout, 2, (draft) => {
        draft.roles[ROLE]!.conversations.claude = id(0xe2);
      });
      clock += 60_000;
      await served.poll();
      expect(readChannelStatus(served.layout, ROLE)).toEqual(first);
      lineage.add([id(0xe2), id(0xe1), "clear", "-home-user-other"]);
      clock += 60_000 - 1;
      await served.poll();
      expect(readChannelStatus(served.layout, ROLE)).toEqual(first);
      clock += 1;
      await served.poll();
      expect(readChannelStatus(served.layout, ROLE)).toEqual({
        ...first,
        conversation: id(0xe2),
      });
    } finally {
      await served.stop();
    }
  });

  it("scans the lineage at most once per interval while unresolved", async () => {
    const lineage = transcripts([]);
    let clock = 1_000_000;
    const served = await launch(id(0xe1), lineage.dir, () => clock);
    try {
      // The successor appears after the scan at start; the next scan waits for the interval.
      lineage.add([id(0xe1), OLD, "clear"]);
      clock += 60_000 - 1;
      await served.poll();
      expect(existsSync(statusFile(served.layout))).toBe(false);
      clock += 1;
      await served.poll();
      expect(readChannelStatus(served.layout, ROLE)).toMatchObject({ conversation: id(0xe1) });
    } finally {
      await served.stop();
    }
  });
});
