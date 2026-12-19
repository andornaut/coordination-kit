import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { roleCheck } from "../../commands/roleCheck.ts";
import { type Layout, validateConfig } from "../../core/configuration/layout.ts";
import { CODEX_TECH, coordinatorConfig, registryInput } from "../../core/testFixtures.ts";
import type { Registry } from "../../registry/schema.ts";
import { connectControl } from "../codex/rpc.ts";
import { resolveCodexControlSocket } from "./endpoints.ts";

const HOME = "/managed-home";
const MANAGED = `${HOME}/.codex/app-server-control/app-server-control.sock`;
const ROLES = ["archies-dog-walks/tech"];
const UNAVAILABLE = {
  ok: false,
  problems: [{ code: "codex-socket-unavailable", subject: "archies-dog-walks/tech" }],
  roles: [{ exists: null, socket: false }],
};
const BASE = mkdtempSync(join(tmpdir(), "coordination-kit-"));
mkdirSync(join(BASE, "archies-dog-walks"));
mkdirSync(join(BASE, "game-coordinator"));
const LAYOUT = {
  config: validateConfig(coordinatorConfig()),
  root: join(BASE, "game-coordinator"),
} as unknown as Layout;
const REGISTRY = { ...registryInput(), harness: "codex" } as unknown as Registry;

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

  it("checks a Codex role over the managed socket", async () => {
    const close = vi.fn();
    const call = vi.fn(() => Promise.resolve({ thread: { id: CODEX_TECH } }));
    vi.mocked(connectControl).mockResolvedValueOnce({ call, close });
    const result = await roleCheck({ HOME }, LAYOUT, REGISTRY, ROLES);
    expect(result).toMatchObject({ ok: true, roles: [{ exists: true, socket: true }] });
    expect(statSync).toHaveBeenCalledExactlyOnceWith(MANAGED);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(expect.any(Number), MANAGED);
    expect(call).toHaveBeenCalledExactlyOnceWith("thread/read", {
      includeTurns: false,
      threadId: CODEX_TECH,
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("refuses a socket override containing NUL without managed discovery", async () => {
    const env = { CODEX_CONTROL_SOCKET: "/explicit\0socket", HOME };
    expect(await roleCheck(env, LAYOUT, REGISTRY, ROLES)).toMatchObject(UNAVAILABLE);
    expect(statSync).not.toHaveBeenCalled();
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("refuses a missing configured socket without trying the managed socket", async () => {
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw new Error("missing socket");
    });
    const env = { CODEX_CONTROL_SOCKET: "/explicit/missing.sock", HOME };
    expect(await roleCheck(env, LAYOUT, REGISTRY, ROLES)).toMatchObject(UNAVAILABLE);
    expect(statSync).toHaveBeenCalledExactlyOnceWith("/explicit/missing.sock");
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("reports a missing managed socket without requiring an environment override", async () => {
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw new Error("missing socket");
    });
    expect(await roleCheck({ HOME }, LAYOUT, REGISTRY, ROLES)).toMatchObject(UNAVAILABLE);
    expect(statSync).toHaveBeenCalledExactlyOnceWith(MANAGED);
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("does not fall back when the explicitly configured socket refuses a probe", async () => {
    const env = { CODEX_CONTROL_SOCKET: "/explicit/refused.sock", HOME };
    expect(await roleCheck(env, LAYOUT, REGISTRY, ROLES)).toMatchObject(UNAVAILABLE);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(
      expect.any(Number),
      "/explicit/refused.sock",
    );
  });
});
