import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningServer } from "../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../adapters/shared/wakeFile.ts";
import type { Handler } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { workspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  coordinatorConfig,
  makeFixture,
  TEST_NOW,
  writeFixtureJson,
} from "../core/testFixtures.ts";
import { fixtureSessions, registerSessions } from "../registry/testRegistry.ts";
import { storePath } from "../store/db.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { COORDINATOR, storeFixture, withStore } from "../store/testStore.ts";
import { crewCheckCommand } from "./crewCheck.ts";
import { crewListCommand, wakePause, wakeResume } from "./crewList.ts";
import { status } from "./status.ts";
import { crewJoin } from "./store/session.ts";

const SOCKET = "/run/fixture/codex.sock";

async function run(handler: Handler, root: string, ...args: string[]) {
  return runWith({ CODEX_CONTROL_SOCKET: SOCKET }, handler, root, ...args);
}

async function runWith(env: NodeJS.ProcessEnv, handler: Handler, root: string, ...args: string[]) {
  let out = "";
  let err = "";
  const io = {
    cwd: "/",
    env,
    format: "json" as const,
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
  registerSessions(layout, fixtureSessions());
  return { base: realpathSync(base), layout, root: realpathSync(root) };
}

describe("crew list", () => {
  it("reads a new workspace without a state folder", async () => {
    const { root: unresolved } = makeFixture();
    const root = realpathSync(unresolved);
    const list = await run(crewListCommand, root);
    expect(list.code).toBe(0);
    expect(list.json).toMatchObject({
      codexControlSocket: SOCKET,
      revision: 0,
      stateDir: join(root, ".coordination-kit"),
    });
    expect(list.json.crews.every(({ sessions }: { sessions: unknown[] }) => !sessions.length)).toBe(
      true,
    );
    expect(await run(crewCheckCommand, root)).toMatchObject({ code: 0, json: { ok: true } });
    expect(await run(status, root)).toMatchObject({ code: 0, json: { unread: [] } });
    const joined = await run(
      crewJoin,
      root,
      "game-coordinator",
      "--harness",
      "codex",
      "--conversation",
      "00000000-0000-4000-8000-000000000001",
    );
    expect(joined).toMatchObject({ code: 0, json: { joined: true } });
  });

  it("resolves links in the root and the state folder alike", async () => {
    const { base, root } = fixture();
    const link = join(base, "linked-root");
    symlinkSync(root, link);
    expect((await run(crewListCommand, link)).json).toMatchObject({
      root,
      stateDir: join(root, ".coordination-kit"),
    });
  });

  it("refuses an invalid Codex control socket setting with a code and reason", async () => {
    const { root } = fixture();
    expect(await runWith({ CODEX_CONTROL_SOCKET: "relative.sock" }, crewListCommand, root)).toEqual(
      {
        code: 3,
        err:
          '{"error":"codex-control-socket-invalid","reason":"CODEX_CONTROL_SOCKET must be a ' +
          'nonempty absolute path without NUL bytes"}\n',
        json: null,
      },
    );
    expect(await runWith({ HOME: "relative" }, crewListCommand, root)).toMatchObject({
      code: 3,
      err: expect.stringContaining('"error":"codex-control-socket-invalid"'),
    });
  });

  it("prints every app and configured crew with its sessions and absolute paths", async () => {
    const { base, root } = fixture();
    const result = await run(crewListCommand, root);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(Object.keys(result.json)).toEqual([
      "schema",
      "apps",
      "codexControlSocket",
      "crews",
      "revision",
      "root",
      "stateDir",
    ]);
    expect(result.json).toMatchObject({
      codexControlSocket: SOCKET,
      revision: 1,
      root,
      stateDir: join(root, ".coordination-kit"),
    });
    expect(result.json.apps[0]).toEqual({
      app: "archies-dog-walks",
      branch: "main",
      instructions: null,
      name: "Archie",
      path: join(base, "archies-dog-walks"),
      short: "archie",
    });
    expect(result.json.apps.map(({ app }: { app: string }) => app)).toEqual([
      "archies-dog-walks",
      "art-kit",
      "chibis-way-home",
      "delivery-kit",
      "game-coordinator",
      "game-kit",
    ]);
    // Every configured crew, with or without sessions.
    expect(result.json.crews).toHaveLength(10);
    const crew = (address: string) =>
      result.json.crews.find((entry: { address: string }) => entry.address === address);
    const app = join(base, "archies-dog-walks");
    const session = {
      clearedFrom: [],
      codexResetFrom: [],
      joinedAt: TEST_NOW,
      frontend: null,
    };
    expect(crew("archies-dog-walks/tech")).toEqual({
      address: "archies-dog-walks/tech",
      app: "archies-dog-walks",
      base: "archie-tech",
      claudeLaunchCwd: app,
      codexNativeCwd: app,
      crew: "tech",
      cwd: app,
      default: true,
      instructions: null,
      sessions: [
        {
          ...session,
          conversation: CLAUDE_TECH,
          harness: "claude",
          lead: true,
          name: "archie-tech",
        },
        {
          ...session,
          conversation: CODEX_TECH,
          harness: "codex",
          lead: false,
          name: "archie-tech-2",
        },
      ],
      short: "archie",
    });
    expect(crew("archies-dog-walks/art")).toMatchObject({ default: false, sessions: [] });
    expect(crew("game-coordinator")).toMatchObject({
      base: "game-coordinator",
      crew: null,
      cwd: root,
      default: true,
      sessions: [{ conversation: CLAUDE_COORDINATOR, lead: true, name: "game-coordinator" }],
    });
    expect((await run(crewListCommand, root, "game-coordinator")).code).toBe(2);
  });

  it("reports app and crew instructions in each app's or the top-level root, else null", async () => {
    const { base, root } = fixture();
    const write = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "# Instructions\n");
    };
    const configure = (top?: string, archie?: string) => {
      const config = coordinatorConfig() as { apps: Record<string, Record<string, unknown>> };
      if (archie !== undefined) {
        config.apps["archies-dog-walks"]!.instructionsRoot = archie;
      }
      writeFixtureJson(join(root, "coordination-kit.json"), {
        ...config,
        ...(top === undefined ? {} : { instructionsRoot: top }),
      });
    };
    const paths = async () => {
      const { json } = await run(crewListCommand, root);
      type Entry = { instructions: string | null };
      const byApp = (entries: (Entry & { app: string })[]) =>
        entries
          .filter(({ app }) => ["archies-dog-walks", "game-coordinator"].includes(app))
          .map(({ app, instructions }) => [app, instructions]);
      return {
        apps: byApp(json.apps),
        crews: json.crews
          .filter(({ address }: { address: string }) =>
            ["archies-dog-walks/tech", "game-coordinator"].includes(address),
          )
          .map(({ address, instructions }: Entry & { address: string }) => [address, instructions]),
      };
    };
    // A declared crew's own instructions are named by the crew, an app's by the app ID. An app
    // without declared crews has only the app instructions. Without either key the root is
    // docs/crews.
    const tech = join(root, "docs/crews/tech.md");
    const coordinator = join(root, "docs/crews/game-coordinator.md");
    expect(await paths()).toEqual({
      apps: [
        ["archies-dog-walks", null],
        ["game-coordinator", null],
      ],
      crews: [
        ["archies-dog-walks/tech", null],
        ["game-coordinator", null],
      ],
    });
    write(tech);
    write(coordinator);
    expect(await paths()).toEqual({
      apps: [
        ["archies-dog-walks", null],
        ["game-coordinator", coordinator],
      ],
      crews: [
        ["archies-dog-walks/tech", tech],
        ["game-coordinator", null],
      ],
    });
    // The app's own instructions root overrides the top-level one, for that app only.
    configure("docs/crews", "../archies-dog-walks/instructions");
    const own = join(base, "archies-dog-walks/instructions/tech.md");
    const app = join(base, "archies-dog-walks/instructions/archies-dog-walks.md");
    write(own);
    write(app);
    expect(await paths()).toEqual({
      apps: [
        ["archies-dog-walks", app],
        ["game-coordinator", coordinator],
      ],
      crews: [
        ["archies-dog-walks/tech", own],
        ["game-coordinator", null],
      ],
    });
  });
});

describe("crew list default branch", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const branch = async (root: string) => {
    const { json } = await run(crewListCommand, root);
    return json.apps.find(({ app }: { app: string }) => app === "game-coordinator").branch;
  };

  it("reports the HEAD branch of the checkout's only remote, else main", async () => {
    const { root } = fixture();
    git(root, "checkout", "-q", "-b", "trunk");
    expect(await branch(root)).toBe("main");
    git(root, "remote", "add", "upstream", join(root, "unused-remote"));
    expect(await branch(root)).toBe("main");
    git(root, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/develop");
    expect(await branch(root)).toBe("develop");
    git(root, "remote", "add", "origin", join(root, "unused-remote"));
    expect(await branch(root)).toBe("main");
  });
});

describe("wake", () => {
  it("pauses and resumes workspace wakes, which status reports", async () => {
    const { root } = fixture();
    const paused = async () => (await run(status, root)).json.wakes;
    expect(await paused()).toEqual({ paused: false });
    expect(await run(wakePause, root)).toEqual({
      code: 0,
      err: "",
      json: { paused: true, schema: 1 },
    });
    expect(await run(wakePause, root)).toEqual({
      code: 0,
      err: "",
      json: { paused: true, schema: 1 },
    });
    expect(await paused()).toEqual({ paused: true });
    expect(await run(wakeResume, root)).toEqual({
      code: 0,
      err: "",
      json: { paused: false, schema: 1, wakes: [] },
    });
    expect(await paused()).toEqual({ paused: false });
    expect((await run(wakePause, root, "--extra")).code).toBe(2);
  });

  it("keeps wakes paused when the store cannot be opened", async () => {
    const { layout, root } = storeFixture();
    expect((await run(wakePause, root)).json).toMatchObject({ paused: true });
    withStore(layout, (store) =>
      sendMessage(
        store,
        { conversation: COORDINATOR, crew: "game-coordinator" },
        { body: "Held.", id: "00000000-0000-4000-8000-000000000002", to: "archies-dog-walks/tech" },
      ),
    );
    writeFileSync(join(storePath(layout), "journal", "batches", "stray"), "");
    expect(await run(wakeResume, root)).toMatchObject({ code: 3 });
    expect(workspaceWakePaused(layout)).toBe(true);
  });

  it("wakes the sessions that have messages waiting when wakes resume", async () => {
    const { layout, root } = storeFixture();
    await runningServer(layout, "archie-tech");
    expect((await run(wakePause, root)).json).toMatchObject({ paused: true });
    // A message sent while wakes pause waits with no wake.
    withStore(layout, (store) =>
      sendMessage(
        store,
        { conversation: COORDINATOR, crew: "game-coordinator" },
        {
          body: "Resume.",
          id: "00000000-0000-4000-8000-000000000001",
          to: "archies-dog-walks/tech",
        },
      ),
    );
    expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
    expect(await run(wakeResume, root)).toEqual({
      code: 0,
      err: "",
      json: {
        paused: false,
        schema: 1,
        wakes: [{ crew: "archies-dog-walks/tech", status: "accepted" }],
      },
    });
    expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(true);
  });
});
