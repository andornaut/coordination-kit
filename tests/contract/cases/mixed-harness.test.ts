import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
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
  const apps: Record<string, unknown> = {
    "art-kit": { path: "../art-kit" },
    "game-coordinator": { path: ".", short: "coord" },
  };
  let index = 1;
  for (const [id, name, short] of [
    [ARCHIE, "Archie", "archie"],
    [CHIBI, "Chibi", "chibi"],
    [ADA, "Ada the Navigator", "ada"],
  ]) {
    apps[id!] = {
      defaultRole: "tech",
      name,
      path: `../${id}`,
      roles: ["art", "gameplay", "tech"],
      short,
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
  const command = bare(ws, words);
  return execute({ ...command, env: { ...command.env, ...env } });
}

function registryText(ws: Workspace): string {
  return readFileSync(join(ws.coordinator, ".coordination-kit", "registry.json"), "utf8");
}

describe("mixed harness CLI", () => {
  const workspace = workspaces();

  it("a handoff moves the selected roles and preserves unselected owners and delivery state", async () => {
    const ws = workspace({ game: ARCHIE });
    configure(ws);
    const before = structuredClone(ws.registry());
    const control = ws.read("delivery-control.json");
    const opened = await run(ws, ["handoff", "open", "--harness", "claude", ARCHIE, CHIBI]);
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
    // Each target joins during the handoff; a Claude ID registered before it does not count.
    for (const [game, first] of [
      [ARCHIE, 1],
      [CHIBI, 7],
    ] as const) {
      for (const { claude, role } of gameRoles(first, true)) {
        const joined = await run(ws, ["role", "join", `${game}/${role}`], {
          CLAUDE_CODE_SESSION_ID: claude!,
        });
        expect(joined.code, joined.stderr).toBe(0);
      }
    }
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
  });

  it("role check probes each role on its own harness and changes nothing", async () => {
    const ws = workspace({ game: ARCHIE });
    configure(ws);
    const registry = ws.registry();
    for (const role of ["art", "gameplay", "tech"]) {
      registry.roles[`${ARCHIE}/${role}`]!.harness = "claude";
    }
    ws.writeRegistry(registry);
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
        problems: [
          { code: "conversation-missing", subject: `${ARCHIE}/gameplay` },
          { code: "conversation-missing", subject: `${ARCHIE}/tech` },
        ],
        roles: [
          { address: `${ARCHIE}/art`, exists: true, harness: "claude" },
          { address: `${ARCHIE}/gameplay`, exists: false, harness: "claude" },
          { address: `${ARCHIE}/tech`, exists: false, harness: "claude" },
        ],
        schema: 1,
        warnings: [],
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
        JSON.parse(all.stdout).problems.map((row: { code: string; subject: string }) => [
          row.subject,
          row.code,
        ]),
      ).toEqual([
        [`${ARCHIE}/gameplay`, "conversation-missing"],
        [`${ARCHIE}/tech`, "conversation-missing"],
        [`${CHIBI}/tech`, "conversation-unknown"],
      ]);
      expect(registryText(ws)).toBe(before);
    } finally {
      await socket.close();
    }
    delete ws.env.CODEX_CONTROL_SOCKET;
    expect((await run(ws, ["role", "check", `${ADA}/art`])).stdout).toContain(
      '"code":"codex-socket-unavailable"',
    );
  });
});
