import { describe, expect, it } from "vitest";

import { resolveCodexControlSocket } from "./endpoints.ts";

const HOME = "/managed-home";
const MANAGED = `${HOME}/.codex/app-server-control/app-server-control.sock`;

describe("Codex endpoint selection", () => {
  it("selects the managed socket under HOME without an override", () => {
    expect(resolveCodexControlSocket({ env: { HOME } })).toEqual({
      path: MANAGED,
      source: "managed",
    });
  });

  it("selects the configured socket over the managed one", () => {
    const env = { CODEX_CONTROL_SOCKET: "/explicit/control.sock", HOME };
    expect(resolveCodexControlSocket({ env })).toEqual({
      path: "/explicit/control.sock",
      source: "environment",
    });
  });

  it.each(["relative.sock", "/explicit\0socket", ""])(
    "rejects the configured path %j without falling back or exposing the value",
    (path) => {
      expect(() =>
        resolveCodexControlSocket({ env: { CODEX_CONTROL_SOCKET: path, HOME } }),
      ).toThrowError(/^CODEX_CONTROL_SOCKET must be a nonempty absolute path without NUL bytes$/);
    },
  );

  it.each([
    [{}, /^HOME is not set, and the default path of the Codex control socket is in it$/],
    [{ HOME: "" }, /^HOME is not set, /],
    [
      { HOME: "relative" },
      /^HOME must be an absolute path to locate the managed Codex control socket$/,
    ],
  ])("refuses managed discovery with the environment %j", (env, reason) => {
    expect(() => resolveCodexControlSocket({ env })).toThrowError(reason);
  });
});
