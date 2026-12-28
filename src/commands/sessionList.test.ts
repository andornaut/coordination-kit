import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, type Handler } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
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
import { sessionListCommand } from "./sessionList.ts";
import { statusCommand } from "./status.ts";
import { sessionJoin } from "./store/session.ts";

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

describe("session list", () => {
  it("reads a new workspace without a state folder", async () => {
    const { root: unresolved } = makeFixture();
    const root = realpathSync(unresolved);
    const list = await run(sessionListCommand, root);
    expect(list.code).toBe(0);
    expect(list.json).toMatchObject({
      codexControlSocket: SOCKET,
      revision: 0,
      stateDir: join(root, ".coordination-kit"),
    });
    expect(list.json.roles.every(({ sessions }: { sessions: unknown[] }) => !sessions.length)).toBe(
      true,
    );
    expect((await run(statusCommand(), root)).json).toMatchObject({ sessions: [], unread: [] });
    const joined = await run(
      sessionJoin,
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
    expect((await run(sessionListCommand, link)).json).toMatchObject({
      workspace: root,
      stateDir: join(root, ".coordination-kit"),
    });
  });

  it("refuses an invalid Codex control socket setting with a code and reason", async () => {
    const { root } = fixture();
    expect(
      await runWith({ CODEX_CONTROL_SOCKET: "relative.sock" }, sessionListCommand, root),
    ).toEqual({
      code: 3,
      err:
        '{"error":"codex-control-socket-invalid","reason":"CODEX_CONTROL_SOCKET must be a ' +
        'nonempty absolute path without NUL bytes"}\n',
      json: null,
    });
    expect(await runWith({ HOME: "relative" }, sessionListCommand, root)).toMatchObject({
      code: 3,
      err: expect.stringContaining('"error":"codex-control-socket-invalid"'),
    });
  });

  it("prints every project and configured role with its sessions and absolute paths", async () => {
    const { base, root } = fixture();
    const result = await run(sessionListCommand, root);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(Object.keys(result.json)).toEqual([
      "schema",
      "codexControlSocket",
      "projects",
      "revision",
      "roles",
      "stateDir",
      "workspace",
    ]);
    expect(result.json).toMatchObject({
      codexControlSocket: SOCKET,
      revision: 1,
      workspace: root,
      stateDir: join(root, ".coordination-kit"),
    });
    expect(result.json.projects[0]).toEqual({
      project: "archies-dog-walks",
      branch: "main",
      instructions: null,
      name: "Archie",
      path: join(base, "archies-dog-walks"),
      short: "archie",
    });
    expect(result.json.projects.map(({ project }: { project: string }) => project)).toEqual([
      "archies-dog-walks",
      "art-kit",
      "chibis-way-home",
      "delivery-kit",
      "game-coordinator",
      "game-kit",
    ]);
    // Every configured role, with or without sessions.
    expect(result.json.roles).toHaveLength(10);
    const address = (address: string) =>
      result.json.roles.find((entry: { address: string }) => entry.address === address);
    const project = join(base, "archies-dog-walks");
    const session = {
      clearedFrom: [],
      codexResetFrom: [],
      joinedAt: TEST_NOW,
      frontend: null,
    };
    expect(address("archies-dog-walks/tech")).toEqual({
      address: "archies-dog-walks/tech",
      project: "archies-dog-walks",
      base: "archie-tech",
      claudeLaunchCwd: root,
      codexNativeCwd: root,
      role: "tech",
      cwd: project,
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
          name: "archie-tech-codex",
        },
      ],
      short: "archie",
    });
    expect(address("archies-dog-walks/art")).toMatchObject({ default: false, sessions: [] });
    expect(address("game-coordinator")).toMatchObject({
      base: "game-coordinator",
      role: null,
      cwd: root,
      default: true,
      sessions: [{ conversation: CLAUDE_COORDINATOR, lead: true, name: "game-coordinator" }],
    });
  });

  it("lists only the roles of the projects and the roles named", async () => {
    const { root } = fixture();
    const { json } = await run(
      sessionListCommand,
      root,
      "archies-dog-walks/tech",
      "game-coordinator",
    );
    const names = (rows: Record<string, string>[], key: string) => rows.map((row) => row[key]);
    expect(names(json.roles, "address")).toEqual(["archies-dog-walks/tech", "game-coordinator"]);
    expect(names(json.projects, "project")).toEqual(["archies-dog-walks", "game-coordinator"]);
    const codex = await run(sessionListCommand, root, "--harness", "codex");
    expect(codex.json.roles).toMatchObject([
      { address: "archies-dog-walks/tech", sessions: [{ lead: false, name: "archie-tech-codex" }] },
    ]);
    expect(names(codex.json.projects, "project")).toEqual(["archies-dog-walks"]);
    expect((await run(sessionListCommand, root, "--harness", "emacs")).code).toBe(2);
    const whole = await run(sessionListCommand, root, "archies-dog-walks");
    expect(whole.json.roles.length).toBeGreaterThan(1);
    expect(await run(sessionListCommand, root, "archie-tech")).toMatchObject({
      code: 3,
      err:
        '{"error":"address-unknown","reason":"there is no project archie-tech; ' +
        'session list prints the addresses"}\n',
    });
  });

  it("reports project and role instructions in each project's or the top-level root, else null", async () => {
    const { base, root } = fixture();
    const write = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "# Instructions\n");
    };
    const configure = (top?: string, archie?: string) => {
      const config = coordinatorConfig() as { projects: Record<string, Record<string, unknown>> };
      if (archie !== undefined) {
        config.projects["archies-dog-walks"]!.instructionsRoot = archie;
      }
      writeFixtureJson(join(root, "coordination-kit.json"), {
        ...config,
        ...(top === undefined ? {} : { instructionsRoot: top }),
      });
    };
    const paths = async () => {
      const { json } = await run(sessionListCommand, root);
      type Entry = { instructions: string | null };
      const byProject = (entries: (Entry & { project: string })[]) =>
        entries
          .filter(({ project }) => ["archies-dog-walks", "game-coordinator"].includes(project))
          .map(({ instructions, project }) => [project, instructions]);
      return {
        projects: byProject(json.projects),
        roles: json.roles
          .filter(({ address }: { address: string }) =>
            ["archies-dog-walks/tech", "game-coordinator"].includes(address),
          )
          .map(({ address, instructions }: Entry & { address: string }) => [address, instructions]),
      };
    };
    // A declared role's own instructions are named by the role, a project's by the project ID. A
    // project without declared roles has only the project instructions. Without either key the root
    // is docs/roles.
    const tech = join(root, "docs/roles/tech.md");
    const coordinator = join(root, "docs/roles/game-coordinator.md");
    expect(await paths()).toEqual({
      projects: [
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
      projects: [
        ["archies-dog-walks", null],
        ["game-coordinator", coordinator],
      ],
      roles: [
        ["archies-dog-walks/tech", tech],
        ["game-coordinator", null],
      ],
    });
    // The project's own instructions root overrides the top-level one, for that project only.
    configure("docs/roles", "../archies-dog-walks/instructions");
    const own = join(base, "archies-dog-walks/instructions/tech.md");
    const project = join(base, "archies-dog-walks/instructions/archies-dog-walks.md");
    write(own);
    write(project);
    expect(await paths()).toEqual({
      projects: [
        ["archies-dog-walks", project],
        ["game-coordinator", coordinator],
      ],
      roles: [
        ["archies-dog-walks/tech", own],
        ["game-coordinator", null],
      ],
    });
  });
});

describe("session list default branch", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const branch = async (root: string) => {
    const { json } = await run(sessionListCommand, root);
    return json.projects.find(({ project }: { project: string }) => project === "game-coordinator")
      .branch;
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

  it("refuses an unexpected resolution failure instead of printing fallback main", async () => {
    const { base, root } = fixture();
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const tools = join(base, "tools");
    mkdirSync(tools);
    const wrapper = join(tools, "git");
    writeFileSync(
      wrapper,
      `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "remote" ]; then
    printf '%s\\n' 'fatal: synthetic remote failure' >&2
    exit 128
  fi
done
exec "$REAL_GIT" "$@"
`,
    );
    chmodSync(wrapper, 0o755);
    const result = await runWith(
      {
        CODEX_CONTROL_SOCKET: SOCKET,
        PATH: `${tools}:${process.env.PATH}`,
        REAL_GIT: realGit,
      },
      sessionListCommand,
      root,
    );
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.json).toBeNull();
    // Exit 1 failures are text in both formats; only exit 3 refusals are JSON.
    expect(result.err).toBe(
      "coordination-kit: project-git-failed: git-failed: fatal: synthetic remote failure\n",
    );
  });
});
