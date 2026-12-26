import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { writeTranscript } from "../adapters/claude/testFixture.ts";
import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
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
import {
  fixtureSessions,
  registerSessions,
  type SessionInput,
  sessionRecords,
} from "../registry/testRegistry.ts";
import { type SessionCheck, sessionCheck, sessionCheckCommand } from "./sessionCheck.ts";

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

/** Each session's name and the code of its warning, or null. */
function sessionWarnings(result: SessionCheck) {
  return result.sessions.map(({ name }) => [
    name,
    result.warnings.find(({ kind, subject }) => kind === "session" && subject === name)?.code ??
      null,
  ]);
}

describe("session check", () => {
  it("reports Claude sessions from their transcripts, warns on an empty role, never contacts Codex", async () => {
    const input = registry([{ conversation: CLAUDE_TECH, address: `${GAME}/tech` }]);
    const env = { CODEX_CONTROL_SOCKET: await socket(), HOME: home(CLAUDE_TECH) };

    expect(await sessionCheck(env, LAYOUT, input, [GAME])).toEqual({
      ok: true,
      problems: [],
      revision: 7,
      schema: 2,
      sessions: [
        {
          conversation: CLAUDE_TECH,
          address: `${GAME}/tech`,
          exists: true,
          harness: "claude",
          items: [],
          lost: [],
          name: "archie-tech",
          // A session without a wake server runs while its conversation exists.
          running: true,
          socket: null,
        },
      ],
      warnings: [`${GAME}/art`, `${GAME}/gameplay`].map((address) => ({
        code: "role-empty",
        kind: "role",
        message: "the role has no sessions",
        subject: address,
      })),
    });
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("warns of a missing transcript apart from an unknown one", async () => {
    const input = registry([
      { conversation: CLAUDE_TECH, address: `${GAME}/tech` },
      { conversation: CLAUDE_COORDINATOR, address: "game-coordinator" },
    ]);
    const roles = [`${GAME}/tech`, "game-coordinator"];
    const problems = async (env: NodeJS.ProcessEnv) => {
      const result = await sessionCheck(env, LAYOUT, input, roles);
      // A session recorded before its first launch does not fail the check.
      expect(result.ok).toBe(true);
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

    const result = await sessionCheck({ CODEX_CONTROL_SOCKET: path }, LAYOUT, input, [GAME]);

    expect(result.ok).toBe(true);
    expect(
      result.sessions.map(({ exists, name, running, socket }) => [name, exists, running, socket]),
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
      await sessionCheck({ CODEX_CONTROL_SOCKET: path }, LAYOUT, input, [`${GAME}/tech`]);
    const unavailable = (path: string) => ({
      ok: false,
      problems: [{ code: "codex-socket-unavailable", kind: "socket", subject: path }],
      sessions: [{ exists: null, running: null, socket: false }],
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

  it("reports a Vibe conversation as missing until its start hook ran, else unknown without a marker", async () => {
    const input = registry([
      { conversation: ART_CODEX, address: `${GAME}/art`, harness: "vibe" },
      { conversation: GAMEPLAY_CODEX, address: `${GAME}/gameplay`, harness: "vibe" },
    ]);
    const hooked: Registry = {
      ...input,
      sessions: input.sessions.map((session) =>
        session.address === `${GAME}/gameplay` ? { ...session, hookedAt: TEST_NOW } : session,
      ),
    };
    const result = await sessionCheck({}, LAYOUT, hooked, [`${GAME}/art`, `${GAME}/gameplay`]);
    expect(result.ok).toBe(true);
    expect(result.sessions.map(({ exists, name }) => [name, exists])).toEqual([
      ["archie-art", false],
      ["archie-gameplay", null],
    ]);
    expect(sessionWarnings(result)).toEqual([
      ["archie-art", "conversation-missing"],
      ["archie-gameplay", null],
    ]);
  });

  it("prints the report and exits 1 only for a problem, here the unavailable Codex socket", async () => {
    const { root } = makeFixture();
    registerSessions(loadLayout(root), fixtureSessions());
    const run = async (...args: string[]) => {
      let out = "";
      let err = "";
      const io = {
        cwd: root,
        env: { HOME: home(CLAUDE_COORDINATOR) },
        format: "json" as const,
        err: (text: string) => {
          err += text;
        },
        out: (text: string) => {
          out += text;
        },
      };
      const code = await sessionCheckCommand(io, root, args);
      const printed = JSON.parse(out) as { ok: boolean };
      return { code, err, keys: Object.keys(printed).slice(0, 2), ok: printed.ok };
    };

    const keys = ["schema", "ok"];
    expect(await run("game-coordinator")).toEqual({ code: 0, err: "", keys, ok: true });
    expect(await run()).toEqual({ code: 1, err: "", keys, ok: false });
  });
});
