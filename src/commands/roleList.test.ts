import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
    ]);
    expect(result.json).toMatchObject({
      codexControlSocket: SOCKET,
      revision: 1,
      root,
      stateDir: join(root, ".coordination-kit"),
    });
    expect(result.json.apps).toEqual([
      {
        app: "archies-dog-walks",
        path: join(base, "archies-dog-walks"),
        short: "archies-dog-walks",
        name: "Archie",
      },
      {
        app: "art-kit",
        path: join(base, "art-kit"),
        short: "art-kit",
        name: "art-kit",
      },
      {
        app: "chibis-way-home",
        path: join(base, "chibis-way-home"),
        short: "chibis-way-home",
        name: "Chibi",
      },
      {
        app: "delivery-kit",
        path: join(base, "delivery-kit"),
        short: "delivery-kit",
        name: "delivery-kit",
      },
      {
        app: "game-coordinator",
        path: root,
        short: "game-coordinator",
        name: "game-coordinator",
      },
      {
        app: "game-kit",
        path: join(base, "game-kit"),
        short: "game-kit",
        name: "game-kit",
      },
    ]);
    expect(result.json.roles).toEqual([
      {
        address: "archies-dog-walks/tech",
        app: "archies-dog-walks",
        brief: null,
        conversations: { claude: CLAUDE_TECH, codex: CODEX_TECH },
        cwd: join(base, "archies-dog-walks/.worktrees/tech"),
        default: true,
        harness: "claude",
        role: "tech",
        short: "archies-dog-walks",
        worktree: join(base, "archies-dog-walks/.worktrees/tech"),
      },
      {
        address: "game-coordinator",
        app: "game-coordinator",
        brief: null,
        conversations: { claude: CLAUDE_COORDINATOR, codex: null },
        cwd: join(root, ".worktrees/default"),
        default: true,
        harness: "claude",
        role: null,
        short: "game-coordinator",
        worktree: join(root, ".worktrees/default"),
      },
    ]);
  });

  it("reports each role's brief file under its app or a shared briefRoot, else null", async () => {
    const { base, root } = fixture();
    const write = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "# Brief\n");
    };
    const briefs = async () =>
      (await run(roleListCommand, root)).json.roles.map(
        ({ address, brief }: { address: string; brief: string | null }) => [address, brief],
      );
    // A multi-role app's brief is named by the role, a single-role app's by the app ID.
    const tech = join(base, "archies-dog-walks/docs/roles/tech.md");
    const coordinator = join(root, "docs/roles/game-coordinator.md");
    write(tech);
    write(coordinator);
    expect(await briefs()).toEqual([
      ["archies-dog-walks/tech", tech],
      ["game-coordinator", coordinator],
    ]);
    writeFixtureJson(join(root, "coordination-kit.json"), {
      ...coordinatorConfig(),
      briefRoot: ".",
    });
    expect(await briefs()).toEqual([
      ["archies-dog-walks/tech", null],
      ["game-coordinator", coordinator],
    ]);
    const shared = join(root, "docs/roles/tech.md");
    write(shared);
    expect(await briefs()).toEqual([
      ["archies-dog-walks/tech", shared],
      ["game-coordinator", coordinator],
    ]);
  });

  it("reports each app's configured short name on the app and its roles", async () => {
    const { root } = fixture();
    const config = coordinatorConfig() as { apps: Record<string, Record<string, unknown>> };
    config.apps["archies-dog-walks"]!.short = "archie";
    writeFixtureJson(join(root, "coordination-kit.json"), config);
    const { json } = await run(roleListCommand, root);
    expect(json.apps.find(({ app }: { app: string }) => app === "archies-dog-walks")).toMatchObject(
      { short: "archie" },
    );
    expect(
      json.roles.map(({ address, short }: { address: string; short: string }) => [address, short]),
    ).toEqual([
      ["archies-dog-walks/tech", "archie"],
      ["game-coordinator", "game-coordinator"],
    ]);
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
        err: expect.stringContaining("(role list)\nHint:"),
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
