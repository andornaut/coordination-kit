import { realpathSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Handler } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  coordinatorConfig,
  makeFixture,
  registryInput,
  TEST_CLOCK,
  writeFixtureJson,
} from "../core/testFixtures.ts";
import { createRegistry, type Registry } from "../registry/index.ts";
import { roleListCommand, wakePause, wakeResume, wakeStatus } from "./roleList.ts";

const SOCKET = "/run/fixture/codex.sock";

async function run(handler: Handler, root: string, ...args: string[]) {
  let out = "";
  let err = "";
  const io = {
    cwd: "/",
    env: { CODEX_CONTROL_SOCKET: SOCKET },
    err: (text: string) => {
      err += text;
    },
    out: (text: string) => {
      out += text;
    },
  };
  const code = await handler(io, root, args);
  return { code, err, json: out === "" ? null : JSON.parse(out) };
}

function fixture() {
  const { base, root } = makeFixture();
  const layout = loadLayout(root);
  createRegistry(TEST_CLOCK, layout, {
    ...(registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">),
    harness: "claude",
  });
  return { base: realpathSync(base), layout, root: realpathSync(root) };
}

describe("role list", () => {
  it("prints every app and registered role with absolute paths", async () => {
    const { base, root } = fixture();
    const result = await run(roleListCommand, root);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(Object.keys(result.json).sort()).toEqual([
      "apps",
      "codexControlSocket",
      "revision",
      "roles",
      "root",
      "stateDir",
      "timezone",
    ]);
    expect(result.json).toMatchObject({
      codexControlSocket: SOCKET,
      revision: 1,
      root,
      stateDir: join(root, ".coordination-kit"),
      timezone: null,
    });
    expect(result.json.apps).toEqual([
      {
        app: "archies-dog-walks",
        path: join(base, "archies-dog-walks"),
        stateDir: join(root, ".coordination-kit", "apps", "archies-dog-walks"),
      },
      {
        app: "art-kit",
        path: join(base, "art-kit"),
        stateDir: join(root, ".coordination-kit", "apps", "art-kit"),
      },
      {
        app: "chibis-way-home",
        path: join(base, "chibis-way-home"),
        stateDir: join(root, ".coordination-kit", "apps", "chibis-way-home"),
      },
      {
        app: "delivery-kit",
        path: join(base, "delivery-kit"),
        stateDir: join(root, ".coordination-kit", "apps", "delivery-kit"),
      },
      {
        app: "game-coordinator",
        path: root,
        stateDir: join(root, ".coordination-kit", "apps", "game-coordinator"),
      },
      {
        app: "game-kit",
        path: join(base, "game-kit"),
        stateDir: join(root, ".coordination-kit", "apps", "game-kit"),
      },
    ]);
    expect(result.json.roles).toEqual([
      {
        address: "archies-dog-walks/tech",
        app: "archies-dog-walks",
        conversations: { claude: CLAUDE_TECH, codex: CODEX_TECH },
        cwd: join(base, "archies-dog-walks"),
        default: true,
        harness: "claude",
        role: "tech",
        worktree: join(base, "archies-dog-walks/.worktrees/tech"),
      },
      {
        address: "game-coordinator",
        app: "game-coordinator",
        conversations: { claude: CLAUDE_COORDINATOR, codex: null },
        cwd: root,
        default: true,
        harness: "claude",
        role: null,
        worktree: root,
      },
    ]);
  });

  it("reports the configured time zone", async () => {
    const { root } = fixture();
    writeFixtureJson(join(root, "coordination-kit.json"), {
      ...coordinatorConfig(),
      timezone: "America/Toronto",
    });
    const result = await run(roleListCommand, root);
    expect(result).toMatchObject({ code: 0, json: { timezone: "America/Toronto" } });
  });

  it("selects roles by address and refuses an unknown or malformed one", async () => {
    const { root } = fixture();
    const selections = await Promise.all(
      ["archies-dog-walks", "archies-dog-walks/tech"].map((address) =>
        run(roleListCommand, root, address),
      ),
    );
    for (const result of selections) {
      expect(result.json.roles.map(({ address }: { address: string }) => address)).toEqual([
        "archies-dog-walks/tech",
      ]);
    }
    expect((await run(roleListCommand, root, "game-coordinator")).json.roles).toHaveLength(1);
    expect(await run(roleListCommand, root, "nobody")).toMatchObject({
      code: 3,
      err: '{"error":"unknown-address"}\n',
      json: null,
    });
    expect(await run(roleListCommand, root, "game-coordinator/tech")).toMatchObject({
      code: 3,
      err: '{"error":"unknown-address"}\n',
    });
    for (const malformed of ["Archie/Tech", "a/b/c", "archies-dog-walks/*"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(roleListCommand, root, malformed)).toMatchObject({
        code: 2,
        err: expect.stringContaining("invalid_role_options (role list)"),
        json: null,
      });
    }
  });
});

describe("wake", () => {
  it("pauses, reports and resumes workspace wakes", async () => {
    const { root } = fixture();
    expect(await run(wakeStatus, root)).toEqual({ code: 0, err: "", json: { paused: false } });
    expect(await run(wakePause, root)).toEqual({ code: 0, err: "", json: { paused: true } });
    expect(await run(wakePause, root)).toEqual({ code: 0, err: "", json: { paused: true } });
    expect(await run(wakeStatus, root)).toEqual({ code: 0, err: "", json: { paused: true } });
    expect(await run(wakeResume, root)).toEqual({ code: 0, err: "", json: { paused: false } });
    expect((await run(wakeStatus, root, "--extra")).code).toBe(2);
  });
});
