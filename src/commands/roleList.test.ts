import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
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
import type { Registry } from "../registry/schema.ts";
import { createRegistry } from "../registry/store.ts";
import { roleListCommand, wakePause, wakeResume } from "./roleList.ts";
import { status } from "./status.ts";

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
  it("resolves links in the root and the state folder alike", async () => {
    const { base, root } = fixture();
    const link = join(base, "linked-root");
    symlinkSync(root, link);
    expect((await run(roleListCommand, link)).json).toMatchObject({
      root,
      stateDir: join(root, ".coordination-kit"),
    });
  });

  it("refuses an invalid Codex control socket setting with a code and reason", async () => {
    const { root } = fixture();
    expect(await runWith({ CODEX_CONTROL_SOCKET: "relative.sock" }, roleListCommand, root)).toEqual(
      {
        code: 3,
        err:
          '{"error":"codex-control-socket-invalid","reason":"CODEX_CONTROL_SOCKET must be a ' +
          'nonempty absolute path without NUL bytes"}\n',
        json: null,
      },
    );
    expect(await runWith({ HOME: "relative" }, roleListCommand, root)).toMatchObject({
      code: 3,
      err: expect.stringContaining('"error":"codex-control-socket-invalid"'),
    });
  });

  it("prints every app and registered role with absolute paths", async () => {
    const { base, root } = fixture();
    const result = await run(roleListCommand, root);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(Object.keys(result.json)).toEqual([
      "schema",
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
        instructions: null,
        branch: "main",
        path: join(base, "archies-dog-walks"),
        short: "archie",
        name: "Archie",
      },
      {
        app: "art-kit",
        instructions: null,
        branch: "main",
        path: join(base, "art-kit"),
        short: "art-kit",
        name: "art-kit",
      },
      {
        app: "chibis-way-home",
        instructions: null,
        branch: "main",
        path: join(base, "chibis-way-home"),
        short: "chibi",
        name: "Chibi",
      },
      {
        app: "delivery-kit",
        instructions: null,
        branch: "main",
        path: join(base, "delivery-kit"),
        short: "delivery",
        name: "delivery-kit",
      },
      {
        app: "game-coordinator",
        instructions: null,
        branch: "main",
        path: root,
        short: "coord",
        name: "game-coordinator",
      },
      {
        app: "game-kit",
        instructions: null,
        branch: "main",
        path: join(base, "game-kit"),
        short: "game-kit",
        name: "game-kit",
      },
    ]);
    expect(result.json.roles).toEqual([
      {
        address: "archies-dog-walks/tech",
        app: "archies-dog-walks",
        instructions: null,
        // A registry without the field reads as an empty chain.
        clearedFrom: [],
        claudeLaunchCwd: join(base, "archies-dog-walks"),
        codexNativeCwd: join(base, "archies-dog-walks"),
        codexResetFrom: [],
        mistralSession: null,
        conversations: { claude: CLAUDE_TECH, codex: CODEX_TECH, mistral: null },
        cwd: join(base, "archies-dog-walks"),
        default: true,
        harness: "claude",
        role: "tech",
        short: "archie",
      },
      {
        address: "game-coordinator",
        app: "game-coordinator",
        instructions: null,
        clearedFrom: [],
        claudeLaunchCwd: root,
        codexNativeCwd: root,
        codexResetFrom: [],
        mistralSession: null,
        conversations: { claude: CLAUDE_COORDINATOR, codex: null, mistral: null },
        cwd: root,
        default: true,
        harness: "claude",
        role: null,
        short: "coord",
      },
    ]);
  });

  it("reports app and role instructions in each app's or the top-level root, else null", async () => {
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
      const { json } = await run(roleListCommand, root);
      type Entry = { instructions: string | null };
      const byApp = (entries: (Entry & { app: string })[]) =>
        entries
          .filter(({ app }) => ["archies-dog-walks", "game-coordinator"].includes(app))
          .map(({ app, instructions }) => [app, instructions]);
      return {
        apps: byApp(json.apps),
        roles: json.roles.map(({ address, instructions }: Entry & { address: string }) => [
          address,
          instructions,
        ]),
      };
    };
    // A declared role's own instructions are named by the role, an app's by the app ID. An app
    // without declared roles has only the app instructions. Without either key the root is
    // docs/roles.
    const tech = join(root, "docs/roles/tech.md");
    const coordinator = join(root, "docs/roles/game-coordinator.md");
    expect(await paths()).toEqual({
      apps: [
        ["archies-dog-walks", null],
        ["game-coordinator", null],
      ],
      roles: [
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
      roles: [
        ["archies-dog-walks/tech", tech],
        ["game-coordinator", null],
      ],
    });
    // The app's own instructions root overrides the top-level one, for that app only.
    configure("docs/roles", "../archies-dog-walks/instructions");
    const own = join(base, "archies-dog-walks/instructions/tech.md");
    const app = join(base, "archies-dog-walks/instructions/archies-dog-walks.md");
    write(own);
    write(app);
    expect(await paths()).toEqual({
      apps: [
        ["archies-dog-walks", app],
        ["game-coordinator", coordinator],
      ],
      roles: [
        ["archies-dog-walks/tech", own],
        ["game-coordinator", null],
      ],
    });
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
      ["game-coordinator", "coord"],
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
      err: '{"error":"address-unknown"}\n',
      json: null,
    });
    // A configured app none of whose roles is registered names no session.
    expect(await run(roleListCommand, root, "chibis-way-home")).toMatchObject({
      code: 3,
      err: '{"error":"role-unregistered"}\n',
      json: null,
    });
    expect(await run(roleListCommand, root, "archies-dog-walks", "chibis-way-home")).toMatchObject({
      code: 3,
      err: '{"error":"role-unregistered"}\n',
    });
    expect(await run(roleListCommand, root, "game-coordinator/tech")).toMatchObject({
      code: 3,
      err: '{"error":"address-unknown"}\n',
    });
    for (const malformed of ["Archie/Tech", "a/b/c", "archies-dog-walks/*"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(roleListCommand, root, malformed)).toMatchObject({
        code: 2,
        err: expect.stringContaining("\nHint: run coordination-kit role list --help\n"),
        json: null,
      });
    }
  });
});

describe("role list default branch", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const branch = async (root: string) => {
    const { json } = await run(roleListCommand, root);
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
      json: { paused: false, schema: 1 },
    });
    expect(await paused()).toEqual({ paused: false });
    expect((await run(wakePause, root, "--extra")).code).toBe(2);
  });
});
