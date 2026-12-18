import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { CodexSocket } from "../lib/codex-socket.ts";
import type { RoleRecord, Workspace } from "../lib/workspace.ts";

const ARCHIE = "archies-dog-walks";
const CHIBI = "chibis-way-home";
const ADA = "ada-the-navigator";

function configure(ws: Workspace): void {
  const roles: Record<string, RoleRecord> = {
    "art-kit": { conversations: { codex: uuid(90) } },
    "game-coordinator": { conversations: { codex: uuid(91) } },
  };
  const apps: Record<string, unknown> = {};
  let index = 1;
  for (const [id, name] of [
    [ARCHIE, "Archie"],
    [CHIBI, "Chibi"],
    [ADA, "Ada the Navigator"],
  ]) {
    apps[id!] = {
      defaultRole: "tech",
      name,
      path: `../${id}`,
      roles: ["art", "gameplay", "tech"],
    };
    for (const role of ["art", "gameplay", "tech"]) {
      roles[`${id}/${role}`] = {
        conversations: { ...(id === ADA ? {} : { claude: uuid(index++) }), codex: uuid(index++) },
      };
    }
  }
  ws.updateCoordinatorConfig({ apps });
  ws.writeRegistry({ schema: 1, revision: 1, harness: "codex", roles });
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** The roles of a game in configuration order, with their Claude and Codex conversation IDs. */
function gameRoles(first: number, claude: boolean) {
  return ["art", "gameplay", "tech"].map((role, offset) => ({
    claude: claude ? uuid(first + offset * 2) : null,
    codex: uuid(first + offset * 2 + (claude ? 1 : 0)),
    role,
  }));
}

/** Run a command as a plain shell, or as a session when `env` names one. */
function run(ws: Workspace, words: string[], env: Record<string, string> = {}) {
  const command = impl.bare(ws, words);
  return execute({ ...command, env: { ...command.env, ...env } });
}

function registryText(ws: Workspace): string {
  return readFileSync(join(ws.coordinator, ".coordination-kit", "registry.json"), "utf8");
}

suite("mixed harness CLI", () => {
  const workspace = workspaces();

  contract(
    "a handoff moves the selected roles and preserves unselected owners and delivery state",
    async () => {
      const ws = workspace({ game: ARCHIE });
      configure(ws);
      const before = structuredClone(ws.registry());
      const control = ws.read("delivery-control.json");
      const opened = await run(ws, ["handoff", "open", "claude", ARCHIE, CHIBI]);
      expect(opened.code, opened.stderr).toBe(0);
      const { handoff } = JSON.parse(opened.stdout);
      expect(handoff).toMatchObject({ from: "codex", state: "preparing", to: "claude" });
      expect(handoff.scope).toHaveLength(6);
      expect(ws.registry()).toEqual(before);
      for (const { codex } of [...gameRoles(1, true), ...gameRoles(7, true)]) {
        const ready = await run(ws, ["handoff", "ready"], { CODEX_THREAD_ID: codex });
        expect(ready.code, ready.stderr).toBe(0);
      }
      expect((await run(ws, ["handoff", "send", handoff.id])).code).toBe(0);
      const completed = await run(ws, ["handoff", "complete", handoff.id]);
      expect(completed.code, completed.stderr).toBe(0);
      expect(JSON.parse(completed.stdout).released).toHaveLength(6);
      const after = ws.registry();
      expect(after.harness).toBe("codex");
      for (const key of [`${ADA}/tech`, "game-coordinator", "art-kit"]) {
        expect(after.roles[key]).toEqual(before.roles[key]);
      }
      for (const game of [ARCHIE, CHIBI]) {
        for (const role of ["art", "gameplay", "tech"]) {
          expect(after.roles[`${game}/${role}`]).toMatchObject({ harness: "claude" });
        }
      }
      expect(ws.read("delivery-control.json")).toBe(control);
      expect(ws.exists("runner.lock")).toBe(false);
    },
  );

  contract("role check probes each role on its own harness and changes nothing", async () => {
    const ws = workspace({ game: ARCHIE });
    configure(ws);
    const registry = ws.registry();
    for (const role of ["art", "gameplay", "tech"]) {
      registry.roles[`${ARCHIE}/${role}`]!.harness = "claude";
    }
    ws.writeRegistry(registry);
    // Every role's derived worktree exists: `<app dir>/.worktrees/<role>`. The single-role apps
    // `configure` registers sit at the root, so they share `.worktrees/default` there.
    const worktree = (key: string) => {
      const [app, role] = key.split("/");
      return role === undefined
        ? join(ws.coordinator, ".worktrees", "default")
        : join(ws.root, app!, ".worktrees", role);
    };
    for (const key of Object.keys(registry.roles)) {
      mkdirSync(worktree(key), { recursive: true });
    }
    // Only Archie's Art has a Claude transcript; Chibi's Tech is the only unknown Codex thread.
    const [art] = gameRoles(1, true);
    const projects = join(ws.home, ".claude", "projects", "fixture");
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${art!.claude!}.jsonl`), "{}\n");
    const unknown = gameRoles(7, true)[2]!.codex;
    const socket = await new CodexSocket(ws).listen();
    socket.on("thread/read", (params: Record<string, unknown>) =>
      params.threadId === unknown
        ? { error: { message: "thread not found" } }
        : { thread: { id: params.threadId } },
    );
    ws.env.CODEX_CONTROL_SOCKET = socket.path;
    try {
      const before = registryText(ws);
      const archie = await run(ws, ["role", "check", ARCHIE]);
      expect(archie).toMatchObject({ code: 1, stderr: "" });
      expect(JSON.parse(archie.stdout)).toMatchObject({
        ok: false,
        roles: [
          { address: `${ARCHIE}/art`, exists: true, harness: "claude", ok: true },
          { address: `${ARCHIE}/gameplay`, harness: "claude", problem: "conversation-missing" },
          { address: `${ARCHIE}/tech`, harness: "claude", problem: "conversation-missing" },
        ],
      });
      // Claude roles never reach the Codex socket.
      expect(socket.methods()).toEqual([]);
      const codex = await run(ws, ["role", "check", ADA, `${CHIBI}/art`]);
      expect(codex.code, codex.stderr).toBe(0);
      expect(JSON.parse(codex.stdout).roles).toHaveLength(4);
      expect(socket.callsOf("thread/read")).toHaveLength(4);
      const all = await run(ws, ["role", "check"]);
      expect(all).toMatchObject({ code: 1, stderr: "" });
      expect(
        JSON.parse(all.stdout)
          .roles.filter((row: { ok: boolean }) => !row.ok)
          .map((row: { address: string; problem: string }) => [row.address, row.problem]),
      ).toEqual([
        [`${ARCHIE}/gameplay`, "conversation-missing"],
        [`${ARCHIE}/tech`, "conversation-missing"],
        [`${CHIBI}/tech`, "conversation-unknown"],
      ]);
      expect(registryText(ws)).toBe(before);
      expect(await run(ws, ["role", "check", "unknown"])).toMatchObject({
        code: 3,
        stderr: '{"error":"unknown-address"}\n',
      });
      expect((await run(ws, ["role", "check", "a/b/c"])).code).toBe(2);
      expect((await run(ws, ["role", "check", "--harness", "claude"])).code).toBe(2);
    } finally {
      await socket.close();
    }
    rmSync(worktree(`${ARCHIE}/art`), { recursive: true });
    expect((await run(ws, ["role", "check", `${ARCHIE}/art`])).stdout).toContain(
      '"problem":"worktree-missing"',
    );
    delete ws.env.CODEX_CONTROL_SOCKET;
    expect((await run(ws, ["role", "check", `${ADA}/art`])).stdout).toContain(
      '"problem":"socket-unavailable"',
    );
  });
  contract("role list reports each app's path and only the kit's own state folder", async () => {
    const ws = workspace({ game: ARCHIE });
    configure(ws);
    const root = realpathSync(ws.coordinator);
    const listed = await run(ws, ["role", "list"]);
    expect(listed.code, listed.stderr).toBe(0);
    const list = JSON.parse(listed.stdout) as Record<string, unknown> & {
      apps: Record<string, unknown>[];
    };
    expect(list.stateDir).toBe(join(root, ".coordination-kit"));
    expect(list).not.toHaveProperty("timezone");
    expect(list.apps.find(({ app }) => app === ARCHIE)).toEqual({
      app: ARCHIE,
      branch: "main",
      brief: null,
      path: realpathSync(ws.repo),
      name: "Archie",
      short: ARCHIE,
    });
    ws.updateCoordinatorConfig({ appStateRoot: "var" });
    const refused = await run(ws, ["role", "list"]);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain('"error":"config-invalid"');
    expect(refused.stderr).toContain(".delivery-kit/");
    expect(existsSync(join(root, "var"))).toBe(false);
  });
  contract("role list derives each role's worktree, and join stores none", async () => {
    const ws = workspace({ game: ARCHIE });
    configure(ws);
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: ws.repo,
        env: {
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Fixture",
          HOME: ws.home,
          PATH: process.env.PATH,
        },
      });
    git("init", "--quiet", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "Start");
    git("worktree", "add", "--quiet", "-b", "sound", join(".worktrees", "sound"));
    const config = ws.coordinatorConfig() as { apps: Record<string, { roles: string[] }> };
    config.apps[ARCHIE]!.roles.push("sound");
    ws.updateCoordinatorConfig({ apps: config.apps });
    const command = impl.bare(ws, ["--root", ws.coordinator, "join", `${ARCHIE}/sound`]);
    const joined = await execute({
      ...command,
      cwd: ws.coordinator,
      env: { ...command.env, CLAUDE_CODE_SESSION_ID: uuid(80) },
    });
    expect(joined.code, joined.stderr).toBe(0);
    const linked = realpathSync(join(ws.repo, ".worktrees", "sound"));
    expect(existsSync(join(linked, ".claude", "skills", ".coordination-kit.json"))).toBe(true);
    const listed = await run(ws, ["role", "list", `${ARCHIE}/sound`, "game-coordinator"]);
    const root = join(realpathSync(ws.coordinator), ".worktrees", "default");
    expect(JSON.parse(listed.stdout).roles).toMatchObject([
      { address: `${ARCHIE}/sound`, cwd: linked, worktree: linked },
      { address: "game-coordinator", cwd: root, worktree: root },
    ]);
    expect(ws.registry().roles[`${ARCHIE}/sound`]).not.toHaveProperty("worktree");
  });
});
