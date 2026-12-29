import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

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

  it("gives the managed path for another one that leads to the same socket", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ck-endpoints-")));
    onTestFinished(() => rmSync(home, { recursive: true }));
    const managed = join(home, ".codex/app-server-control/app-server-control.sock");
    mkdirSync(dirname(managed), { recursive: true });
    writeFileSync(join(home, "other"), "");
    // Node's own realpathSync follows only one of two links to a socket.
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(join(home, "target"), resolve);
    });
    onTestFinished(() => void server.close());
    symlinkSync(join(home, "target"), managed);
    symlinkSync(managed, join(home, "link"));
    const selected = (name: string) =>
      resolveCodexControlSocket({ env: { CODEX_CONTROL_SOCKET: join(home, name), HOME: home } });
    for (const name of ["target", "link"]) {
      expect(selected(name)).toEqual({ path: managed, source: "environment" });
    }
    expect(selected("other").path).toBe(join(home, "other"));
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
