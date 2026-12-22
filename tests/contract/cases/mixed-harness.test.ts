import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { CodexSocket } from "../lib/codex-socket.ts";
import type { SessionInput, Workspace } from "../lib/workspace.ts";

const ARCHIE = "archies-dog-walks";
const CHIBI = "chibis-way-home";
const ADA = "ada-the-navigator";

/** Each game's three crews: Archie's on Claude, Chibi's and Ada's on Codex. */
function configure(ws: Workspace): void {
  const sessions: SessionInput[] = [
    { conversation: uuid(90), crew: "art-kit", harness: "codex" },
    { conversation: uuid(91), crew: "game-coordinator", harness: "codex" },
  ];
  const apps: Record<string, unknown> = {
    "art-kit": { path: "../art-kit" },
    "game-coordinator": { path: ".", short: "coord" },
  };
  let index = 1;
  for (const [id, name, short] of [
    [ARCHIE, "Archie", "archie"],
    [CHIBI, "Chibi", "chibi"],
    [ADA, "Ada the Navigator", "ada"],
  ] as const) {
    apps[id] = {
      defaultCrew: "tech",
      name,
      path: `../${id}`,
      crews: ["art", "gameplay", "tech"],
      short,
    };
    for (const crew of ["art", "gameplay", "tech"]) {
      sessions.push({
        conversation: uuid(index++),
        crew: `${id}/${crew}`,
        harness: id === ARCHIE ? "claude" : "codex",
      });
    }
  }
  ws.updateCoordinatorConfig({ apps });
  ws.writeSessions(sessions);
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** Run a command as a plain shell, or as a session when `env` names one. */
function run(ws: Workspace, words: string[], env: Record<string, string> = {}) {
  const command = bare(ws, ["--format=json", ...words]);
  return execute({ ...command, env: { ...command.env, ...env } });
}

function registryText(ws: Workspace): string {
  return readFileSync(join(ws.coordinator, ".coordination-kit", "registry.json"), "utf8");
}

describe("mixed harness CLI", () => {
  const workspace = workspaces();

  it("crew check probes each session on its own harness and changes nothing", async () => {
    const ws = workspace({ game: ARCHIE });
    configure(ws);
    // Only Archie's Art has a Claude transcript; Chibi's Tech is the only unknown Codex thread.
    const projects = join(ws.home, ".claude", "projects", "fixture");
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${uuid(1)}.jsonl`), "{}\n");
    const unknown = uuid(6);
    const socket = await new CodexSocket(ws).listen();
    socket.on("thread/read", (params: Record<string, unknown>) =>
      params.threadId === unknown
        ? { error: { message: "thread not found" } }
        : { thread: { id: params.threadId } },
    );
    ws.env.CODEX_CONTROL_SOCKET = socket.path;
    try {
      const before = registryText(ws);
      const archie = await run(ws, ["crew", "check", ARCHIE]);
      // Missing conversations are warnings: a session may not have launched yet.
      expect(archie).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(archie.stdout)).toMatchObject({
        ok: true,
        problems: [],
        schema: 1,
        sessions: [
          { crew: `${ARCHIE}/art`, exists: true, harness: "claude", name: "archie-art" },
          { exists: false, harness: "claude", name: "archie-gameplay" },
          { exists: false, harness: "claude", name: "archie-tech" },
        ],
        warnings: [
          { code: "conversation-missing", kind: "session", subject: "archie-gameplay" },
          { code: "conversation-missing", kind: "session", subject: "archie-tech" },
        ],
      });
      // Claude sessions never reach the Codex socket.
      expect(socket.methods()).toEqual([]);
      const codex = await run(ws, ["crew", "check", ADA, `${CHIBI}/art`]);
      expect(codex.code, codex.stdout).toBe(0);
      expect(JSON.parse(codex.stdout).sessions).toHaveLength(4);
      expect(socket.callsOf("thread/read")).toHaveLength(4);
      const all = await run(ws, ["crew", "check"]);
      expect(all).toMatchObject({ code: 0, stderr: "" });
      expect(
        JSON.parse(all.stdout).warnings.map((row: { code: string; subject: string }) => [
          row.subject,
          row.code,
        ]),
      ).toEqual([
        ["archie-gameplay", "conversation-missing"],
        ["archie-tech", "conversation-missing"],
        ["chibi-tech", "conversation-unknown"],
      ]);
      expect(registryText(ws)).toBe(before);
    } finally {
      await socket.close();
    }
    // An unavailable socket is a problem: the report, exit 1 and nothing on stderr.
    delete ws.env.CODEX_CONTROL_SOCKET;
    const unavailable = await run(ws, ["crew", "check", `${ADA}/art`]);
    expect(unavailable).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(unavailable.stdout).problems).toMatchObject([
      { code: "codex-socket-unavailable", kind: "socket" },
    ]);
  });
});
