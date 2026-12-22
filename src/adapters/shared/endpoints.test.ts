import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { crewCheck } from "../../commands/crewCheck.ts";
import { type Layout, validateConfig } from "../../core/configuration/layout.ts";
import { CODEX_TECH, coordinatorConfig, TEST_NOW } from "../../core/testFixtures.ts";
import type { Registry } from "../../registry/schema.ts";
import { connectControl } from "../codex/rpc.ts";
import { resolveCodexControlSocket } from "./endpoints.ts";

const HOME = "/managed-home";
const MANAGED = `${HOME}/.codex/app-server-control/app-server-control.sock`;
const CREWS = ["archies-dog-walks/tech"];
const UNAVAILABLE = {
  ok: false,
  problems: [{ code: "codex-socket-unavailable", kind: "socket" }],
  sessions: [{ exists: null, running: null, socket: false }],
};
const BASE = mkdtempSync(join(tmpdir(), "coordination-kit-"));
mkdirSync(join(BASE, "archies-dog-walks"));
mkdirSync(join(BASE, "game-coordinator"));
const LAYOUT = {
  config: validateConfig(coordinatorConfig()),
  root: join(BASE, "game-coordinator"),
  varDir: join(BASE, "game-coordinator", ".coordination-kit"),
} as unknown as Layout;
const REGISTRY = {
  revision: 1,
  schema: 2,
  sessions: [
    {
      conversation: CODEX_TECH,
      crew: "archies-dog-walks/tech",
      harness: "codex",
      joinedAt: TEST_NOW,
      name: "sample-tech",
    },
  ],
  updatedAt: TEST_NOW,
} as Registry;

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  statSync: vi.fn(() => ({ isSocket: () => true })),
}));

vi.mock("../codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../codex/rpc.ts")>()),
  connectControl: vi.fn(() => {
    throw new Error("unexpected native connection");
  }),
}));

beforeEach(() => vi.clearAllMocks());

describe("Codex endpoint selection", () => {
  it("preserves an explicit option over environment and managed paths without inspecting it", () => {
    expect(
      resolveCodexControlSocket({
        controlSocket: "/chosen/not-created.sock",
        env: { CODEX_CONTROL_SOCKET: "/environment.sock", HOME },
        home: "/other-home",
      }),
    ).toEqual({ path: "/chosen/not-created.sock", source: "option" });
    expect(statSync).not.toHaveBeenCalled();
  });

  it.each([
    [
      "empty option",
      { controlSocket: "", env: { CODEX_CONTROL_SOCKET: "/environment.sock", HOME } },
      /^Codex control socket must be a nonempty absolute path without NUL bytes$/,
    ],
    [
      "relative environment",
      { env: { CODEX_CONTROL_SOCKET: "relative.sock", HOME } },
      /^CODEX_CONTROL_SOCKET must be a nonempty absolute path without NUL bytes$/,
    ],
  ] as const)(
    "rejects %s without falling back or exposing the value",
    (_name, options, message) => {
      expect(() => resolveCodexControlSocket({ ...options, home: "/other-home" })).toThrowError(
        message,
      );
      expect(statSync).not.toHaveBeenCalled();
    },
  );

  it("refuses managed discovery when the home is missing", () => {
    expect(() => resolveCodexControlSocket({ env: {} })).toThrowError(
      /^HOME must be an absolute path to locate the managed Codex control socket$/,
    );
  });

  it("checks a Codex session over the managed socket", async () => {
    const close = vi.fn();
    const call = vi.fn((method: string) =>
      Promise.resolve(
        method === "thread/read"
          ? { thread: { id: CODEX_TECH } }
          : { data: [CODEX_TECH], nextCursor: null },
      ),
    );
    vi.mocked(connectControl).mockResolvedValueOnce({ call, close });
    const result = await crewCheck({ HOME }, LAYOUT, REGISTRY, CREWS);
    expect(result).toMatchObject({
      ok: true,
      sessions: [{ exists: true, running: true, socket: true }],
    });
    expect(statSync).toHaveBeenCalledExactlyOnceWith(MANAGED);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(expect.any(Number), MANAGED);
    expect(call).toHaveBeenCalledWith("thread/read", {
      includeTurns: false,
      threadId: CODEX_TECH,
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("refuses a socket override containing NUL without managed discovery", async () => {
    const env = { CODEX_CONTROL_SOCKET: "/explicit\0socket", HOME };
    expect(await crewCheck(env, LAYOUT, REGISTRY, CREWS)).toMatchObject(UNAVAILABLE);
    expect(statSync).not.toHaveBeenCalled();
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("refuses a missing configured socket without trying the managed socket", async () => {
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw new Error("missing socket");
    });
    const env = { CODEX_CONTROL_SOCKET: "/explicit/missing.sock", HOME };
    expect(await crewCheck(env, LAYOUT, REGISTRY, CREWS)).toMatchObject(UNAVAILABLE);
    expect(statSync).toHaveBeenCalledExactlyOnceWith("/explicit/missing.sock");
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("reports a missing managed socket without requiring an environment override", async () => {
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw new Error("missing socket");
    });
    expect(await crewCheck({ HOME }, LAYOUT, REGISTRY, CREWS)).toMatchObject(UNAVAILABLE);
    expect(statSync).toHaveBeenCalledExactlyOnceWith(MANAGED);
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("does not fall back when the explicitly configured socket refuses a probe", async () => {
    const env = { CODEX_CONTROL_SOCKET: "/explicit/refused.sock", HOME };
    expect(await crewCheck(env, LAYOUT, REGISTRY, CREWS)).toMatchObject(UNAVAILABLE);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(
      expect.any(Number),
      "/explicit/refused.sock",
    );
  });
});
