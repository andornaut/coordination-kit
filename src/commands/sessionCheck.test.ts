import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { writeTranscript } from "../adapters/claude/testFixture.ts";
import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
import { writeConnection } from "../adapters/shared/connection.ts";
import { processFrontend } from "../adapters/shared/process.ts";
import { connectionPath } from "../adapters/shared/wakeFile.ts";
import { sessionLabel } from "../core/address.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  makeFixture,
  scratchDirectory,
  TEST_NOW,
} from "../core/testFixtures.ts";
import type { Registry } from "../registry/schema.ts";
import { sessionsAt } from "../registry/sessions.ts";
import { type SessionInput, sessionRecords } from "../registry/testRegistry.ts";
import { shownRunning } from "../store/sessions/running.ts";
import { sessionCheck, sessionChecks } from "./sessionCheck.ts";

vi.mock("../adapters/codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../adapters/codex/rpc.ts")>()),
  connectControl: vi.fn(() => Promise.reject(new Error("unexpected native connection"))),
}));

beforeEach(() => vi.clearAllMocks());

const GAME = "archies-dog-walks";
const ART_CODEX = "00000000-0000-4000-8000-0000000000e1";
const GAMEPLAY_CODEX = "00000000-0000-4000-8000-0000000000e2";

const LAYOUT = loadLayout(makeFixture().root);

function registry(sessions: readonly SessionInput[]): Registry {
  return {
    revision: 7,
    schema: 3,
    sessions: sessionRecords(LAYOUT.config, sessions),
    updatedAt: TEST_NOW,
  };
}

/** A home whose Claude projects hold a transcript for each given conversation. */
function home(...conversations: string[]): string {
  const directory = scratchDirectory("session-check-home-");
  for (const conversation of conversations) {
    writeTranscript(join(directory, ".claude", "projects", "fixture"), conversation);
  }
  return directory;
}

/** A listening Unix socket the Codex probe can stat; the connection itself is mocked. */
async function socket(): Promise<string> {
  const path = join(scratchDirectory("session-check-socket-"), "control.sock");
  const server: Server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return path;
}

/** A Codex client that reads `threads` and lists `loaded` as the loaded threads. */
function client(
  threads: Record<string, unknown>,
  loaded: readonly string[] = [],
): RpcClient & { close: () => void } {
  return {
    call: vi.fn((method: string, params: unknown) => {
      if (method === "thread/loaded/list") {
        return Promise.resolve({ data: loaded, nextCursor: null });
      }
      const thread = threads[(params as { threadId: string }).threadId];
      return thread instanceof Error ? Promise.reject(thread) : Promise.resolve(thread);
    }),
    close: vi.fn(),
  };
}

/** Check the sessions at `addresses`. */
const check = (env: NodeJS.ProcessEnv, input: Registry, addresses: readonly string[]) =>
  sessionChecks(
    env,
    LAYOUT,
    addresses.flatMap((address) => sessionsAt(input, address)),
  );

/** Each session's name and the code of its warning, or null. */
function sessionWarnings({ sessions, warnings }: Awaited<ReturnType<typeof check>>) {
  return sessions.map(({ record: { address, harness, name } }) => [
    name,
    warnings.find(({ subject }) => subject === sessionLabel({ address, harness }))?.code ?? null,
  ]);
}

describe("session check", () => {
  it("reports Claude sessions from their transcripts and never contacts Codex", async () => {
    const input = registry([{ conversation: CLAUDE_TECH, address: `${GAME}/tech` }]);
    const env = { CODEX_CONTROL_SOCKET: await socket(), HOME: home(CLAUDE_TECH) };

    expect(await sessionCheck(env, LAYOUT, input, [`${GAME}/tech`])).toEqual({
      sessions: [
        {
          conversation: CLAUDE_TECH,
          address: `${GAME}/tech`,
          exists: true,
          harness: "claude",
          items: [],
          lost: [],
          name: "archie-tech",
          // A session without a connection to the wake service runs while its conversation exists.
          running: true,
          socket: null,
        },
      ],
    });
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("warns of a broken connection file, with its path and what writes it again", async () => {
    const path = connectionPath(LAYOUT, "archie-tech");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    onTestFinished(() => rmSync(path));
    const input = registry([{ conversation: CLAUDE_TECH, address: `${GAME}/tech` }]);
    const { warnings } = await check({ HOME: home(CLAUDE_TECH) }, input, [`${GAME}/tech`]);
    expect(warnings).toMatchObject([{ code: "connection-invalid" }]);
    expect(warnings[0]!.message).toContain(path);
    expect(warnings[0]!.message).toContain(`session start ${GAME}/tech --harness claude`);
  });

  it("warns of a missing transcript apart from an unknown one", async () => {
    const input = registry([
      { conversation: CLAUDE_TECH, address: `${GAME}/tech` },
      { conversation: CLAUDE_COORDINATOR, address: "game-coordinator" },
    ]);
    const roles = [`${GAME}/tech`, "game-coordinator"];
    const problems = async (env: NodeJS.ProcessEnv) => {
      const result = await check(env, input, roles);
      // A session recorded before its first launch does not fail the check.
      expect(result.problems).toEqual([]);
      return sessionWarnings(result);
    };

    expect(await problems({ HOME: home(CLAUDE_COORDINATOR) })).toEqual([
      ["archie-tech", "conversation-missing"],
      ["game-coordinator", null],
    ]);
    for (const env of [{}, { HOME: "relative" }, { CLAUDE_CONFIG_DIR: "relative" }]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await problems(env)).toEqual([
        ["archie-tech", "conversation-unknown"],
        ["game-coordinator", "conversation-unknown"],
      ]);
    }
    const connection = connectionPath(LAYOUT, "archie-tech");
    onTestFinished(() => rmSync(connection, { force: true }));
    writeConnection(LAYOUT, {
      address: `${GAME}/tech`,
      client: processFrontend(process.pid)!,
      conversation: CLAUDE_TECH,
      id: "client",
      schema: 1,
      session: "archie-tech",
    });
    expect((await problems({ HOME: home(CLAUDE_COORDINATOR) }))[0]).toEqual(["archie-tech", null]);
    rmSync(connection);
    const config = home(CLAUDE_TECH);
    expect(await problems({ CLAUDE_CONFIG_DIR: join(config, ".claude"), HOME: home() })).toEqual([
      ["archie-tech", null],
      ["game-coordinator", "conversation-missing"],
    ]);
  });

  it("reads every Codex thread over one connection and classifies each answer", async () => {
    const input = registry([
      { conversation: ART_CODEX, address: `${GAME}/art`, harness: "codex" },
      { conversation: GAMEPLAY_CODEX, address: `${GAME}/gameplay`, harness: "codex" },
      { conversation: CODEX_TECH, address: `${GAME}/tech`, harness: "codex" },
    ]);
    const path = await socket();
    const native = client(
      {
        [ART_CODEX]: { thread: { id: ART_CODEX } },
        [CODEX_TECH]: { thread: { id: "00000000-0000-4000-8000-0000000000ff" } },
        [GAMEPLAY_CODEX]: new Error("thread not found"),
      },
      [ART_CODEX],
    );
    vi.mocked(connectControl).mockResolvedValueOnce(native);

    const result = await check({ CODEX_CONTROL_SOCKET: path }, input, [
      `${GAME}/art`,
      `${GAME}/gameplay`,
      `${GAME}/tech`,
    ]);

    expect(result.problems).toEqual([]);
    expect(
      result.sessions.map(({ exists, record, run, socket }) => [
        record.name,
        exists,
        shownRunning(run),
        socket,
      ]),
    ).toEqual([
      ["archie-art", true, true, true],
      ["archie-gameplay", null, false, true],
      ["archie-tech", false, false, true],
    ]);
    expect(sessionWarnings(result)).toEqual([
      ["archie-art", null],
      ["archie-gameplay", "conversation-unknown"],
      ["archie-tech", "conversation-missing"],
    ]);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(expect.any(Number), path);
    expect(native.call).toHaveBeenCalledWith("thread/read", {
      includeTurns: false,
      threadId: ART_CODEX,
    });
    expect(native.close).toHaveBeenCalledOnce();
  });

  it("reports an unavailable socket for a missing path, a regular file or a refused connection", async () => {
    const input = registry([
      { conversation: CODEX_TECH, address: `${GAME}/tech`, harness: "codex" },
    ]);
    const scratch = scratchDirectory("session-check-file-");
    const file = join(scratch, "control.sock");
    writeFileSync(file, "");
    const tech = async (path: string) =>
      await check({ CODEX_CONTROL_SOCKET: path }, input, [`${GAME}/tech`]);
    const unavailable = (path: string) => ({
      problems: [{ code: "codex-socket-unavailable", subject: path }],
      sessions: [{ exists: null, socket: false }],
    });

    for (const path of [join(scratch, "missing.sock"), file]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await tech(path)).toMatchObject(unavailable(path));
    }
    expect(connectControl).not.toHaveBeenCalled();
    const path = await socket();
    expect(await tech(path)).toMatchObject(unavailable(path));
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(expect.any(Number), path);
  });

  it("says that the path of the control socket is too long only when that of its target is", async () => {
    const input = registry([
      { conversation: CODEX_TECH, address: `${GAME}/tech`, harness: "codex" },
    ]);
    const scratch = scratchDirectory("session-check-long-");
    const long = join(scratch, "x".repeat(120));
    mkdirSync(long);
    const target = join(long, "control.sock");
    writeFileSync(target, "");
    const short = join(scratch, "control.sock");
    writeFileSync(short, "");
    const link = join(long, "link.sock");
    symlinkSync(short, link);
    const message = async (path: string) => {
      const found = await check({ CODEX_CONTROL_SOCKET: path }, input, [`${GAME}/tech`]);
      return found.problems.map((problem) => problem.message);
    };
    expect(await message(target)).toEqual([
      expect.stringMatching(/control\.sock has \d+ bytes, .* shorter path$/u),
    ]);
    expect(await message(link)).toEqual(["the Codex control socket does not answer"]);
  });

  it("reports a Vibe conversation as missing until Vibe saved it", async () => {
    const input = registry([
      { conversation: ART_CODEX, address: `${GAME}/art`, harness: "vibe" },
      { conversation: GAMEPLAY_CODEX, address: `${GAME}/gameplay`, harness: "vibe" },
    ]);
    const home = mkdtempSync(join(tmpdir(), "ck-vibe-home-"));
    const saved = join(home, ".vibe", "logs", "session", "unified", GAMEPLAY_CODEX);
    mkdirSync(saved, { recursive: true });
    writeFileSync(join(saved, "meta.json"), "{}");
    const result = await check({ HOME: home }, input, [`${GAME}/art`, `${GAME}/gameplay`]);
    expect(result.problems).toEqual([]);
    expect(result.sessions.map(({ exists, record }) => [record.name, exists])).toEqual([
      ["archie-art", false],
      ["archie-gameplay", true],
    ]);
    expect(sessionWarnings(result)).toEqual([
      ["archie-art", "conversation-missing"],
      ["archie-gameplay", null],
    ]);
  });
});
