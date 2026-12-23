import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { Channel } from "../lib/claude-fixture.ts";
import { CodexSocket } from "../lib/codex-socket.ts";
import { NativeWorld } from "../lib/unblock-native.ts";
import type { Workspace } from "../lib/workspace.ts";

const COORDINATOR = "00000000-0000-4000-8000-0000000000a1";
const TECH = "00000000-0000-4000-8000-0000000000a2";
const ART = "00000000-0000-4000-8000-0000000000a3";
const BODY = "Store contract body.\n";

function configure(ws: Workspace): void {
  ws.writeSessions([
    { conversation: ART, crew: `${ws.game}/art`, harness: "codex" },
    { conversation: TECH, crew: `${ws.game}/tech`, harness: "claude" },
    { conversation: COORDINATOR, crew: "game-coordinator", harness: "claude" },
  ]);
  writeFileSync(join(ws.coordinator, "body.txt"), BODY);
}

async function attempt(ws: Workspace, env: Record<string, string>, words: string[]) {
  const command = bare(ws, words);
  command.env = { ...command.env, ...env };
  return execute(command);
}

async function run(ws: Workspace, env: Record<string, string>, words: string[]) {
  const result = await attempt(ws, env, ["--format=json", ...words]);
  expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** The lifecycle as one recipient sees it, with crew, session, IDs and times as placeholders. */
async function lifecycle(
  ws: Workspace,
  crew: string,
  session: string,
  recipient: Record<string, string>,
  woken: () => Promise<void> = async () => undefined,
) {
  const sender = { CLAUDE_CODE_SESSION_ID: COORDINATOR };
  const key = `review-${crew.replace("/", "-")}`;
  const send = [
    "msg",
    "send",
    "--key",
    key,
    "--to",
    crew,
    "--body-file",
    "body.txt",
    "--link",
    "work:ck-0017",
  ];
  const sent = await run(ws, sender, send);
  await woken();
  const { id } = sent.message as { id: string };
  const work = `${ws.game}:ck-0017`;
  const close = ["msg", "close", id, "--work", work, "--evidence", "commit:abc123"];
  const outputs = [
    sent,
    await run(ws, sender, send),
    await run(ws, recipient, ["msg", "inbox", "--peek"]),
    await run(ws, recipient, ["msg", "inbox"]),
    await run(ws, recipient, ["msg", "inbox"]),
    await run(ws, sender, ["msg", "show", id]),
    await run(ws, recipient, close),
    await run(ws, recipient, close),
    await run(ws, sender, ["msg", "show", id]),
    await run(ws, sender, ["msg", "history", crew]),
  ];
  return JSON.parse(
    JSON.stringify(outputs)
      .replaceAll(crew, "CREW")
      .replaceAll(`"${session}"`, '"SESSION"')
      .replaceAll(id, "ID")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "AT")
      .replace(/"wake":"[0-9a-f-]{36}"/g, '"wake":"WAKE-ID"')
      .replace(/"seq":\d+/g, '"seq":0'),
  ) as unknown;
}

describe("store messages", () => {
  const workspace = workspaces();

  it("the same lifecycle and output on the Claude and Codex adapters", async () => {
    const ws = workspace();
    configure(ws);
    const world = new NativeWorld();
    const thread = world.thread(ART);
    thread.status = { type: "idle" };
    thread.turn = { id: "turn-one", status: "completed" };
    thread.read = { id: ART, parentThreadId: null, source: "cli" };
    const socket = await new CodexSocket(ws).listen();
    world.install(socket);
    socket.on("thread/queue/add", (params: Record<string, unknown>) => ({
      queuedSubmission: {
        clientUserMessageId: params.clientUserMessageId,
        id: "queue-1",
        input: params.input,
      },
    }));
    ws.env.CODEX_CONTROL_SOCKET = socket.path;
    const server = await Channel.serve(ws, TECH, "fixture-tech");
    try {
      // The wake server polls after each message it receives: a ping stands for its timed poll.
      const announced = async () => {
        server.send({ id: 2, jsonrpc: "2.0", method: "ping" });
        await server.waitFor(() => server.channel().length === 1);
      };
      const claude = await lifecycle(
        ws,
        `${ws.game}/tech`,
        "fixture-tech",
        { CLAUDE_CODE_SESSION_ID: TECH },
        announced,
      );
      const codex = await lifecycle(ws, `${ws.game}/art`, "fixture-art", {
        CODEX_THREAD_ID: ART,
      });
      expect(codex).toEqual(claude);
      expect(claude).toMatchObject([
        { duplicate: false, message: { state: "sent" }, wake: { status: "accepted" } },
        { duplicate: true, wake: { status: "coalesced" } },
        { count: 1, messages: [{ body: BODY, state: "sent" }] },
        { count: 1, messages: [{ body: BODY, state: "taken", takenBy: "SESSION" }] },
        { count: 1, messages: [{ body: BODY, state: "taken" }] },
        { message: { body: BODY, id: "ID", state: "taken" }, wake: { outcome: "accepted" } },
        {
          duplicate: false,
          message: { evidence: ["commit:abc123"], state: "closed", work: `${ws.game}:ck-0017` },
        },
        { duplicate: true },
        { message: { state: "closed" } },
        {},
      ]);

      // Each adapter woke its recipient once, with the fixed text and no payload.
      const wakeFile = join(ws.coordinator, ".coordination-kit", "wake", "fixture-tech.json");
      expect(JSON.parse(readFileSync(wakeFile, "utf8"))).toEqual({
        count: 1,
        schema: 2,
        seq: 1,
        session: "fixture-tech",
      });
      expect(server.channel()).toHaveLength(1);
      const adds = socket.callsOf("thread/queue/add");
      expect(adds.map((call) => call.params.input)).toEqual([
        [
          {
            text: expect.stringMatching(/^Coordination Kit notice: 1 message from \S+\. Run `/u),
            text_elements: [],
            type: "text",
          },
        ],
      ]);
      expect(JSON.stringify(socket.calls)).not.toContain("Store contract body");
      expect(socket.methods().filter((method) => method.startsWith("turn/"))).toEqual([]);
    } finally {
      await server.close();
      await socket.close();
    }
  });

  it("stores a declared sender's message in a single-app root after init", async () => {
    const ws = workspace();
    execFileSync("git", ["init", "--quiet", ws.repo], {
      env: { HOME: ws.home, PATH: process.env.PATH },
    });
    writeFileSync(join(ws.repo, "report.md"), BODY);
    const inRepo = async (env: Record<string, string>, words: string[]) => {
      const command = bare(ws, ["--root", ws.repo, ...words]);
      return execute({ ...command, cwd: ws.repo, env: { ...command.env, ...env } });
    };
    const ok = async (env: Record<string, string>, words: string[]) => {
      const result = await inRepo(env, ["--format=json", ...words]);
      expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    writeFileSync(join(ws.repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect((await inRepo({}, ["init", "--short", "fixture"])).code).toBe(0);
    const session = { CLAUDE_CODE_SESSION_ID: TECH };
    await ok(session, ["crew", "join", ws.game]);
    // delivery-kit is neither configured nor registered here: a declared sender label.
    const send = [
      "msg",
      "send",
      "--from",
      "delivery-kit",
      "--to",
      ws.game,
      "--key",
      "run-1",
      "--body-file",
      "report.md",
    ];
    const first = await ok({}, send);
    expect(first).toMatchObject({
      duplicate: false,
      message: { from: "delivery-kit", senderVerification: "declared", to: ws.game },
    });
    const { id } = first.message as { id: string };
    expect(await ok(session, ["msg", "inbox", "--peek"])).toMatchObject({
      count: 1,
      crew: ws.game,
      messages: [{ body: BODY, from: "delivery-kit", id }],
    });
    expect(await ok({}, send)).toMatchObject({ duplicate: true, message: { id } });
  });

  it("reads the body from stdin for --body-file -", async () => {
    const ws = workspace();
    configure(ws);
    const send = ["--format=json", "msg", "send", "--to", ws.game, "--body-file", "-"];
    const sent = await execute(bare(ws, send), { input: BODY });
    expect(sent.code, sent.stderr).toBe(0);
    const bodySha256 = createHash("sha256").update(BODY).digest("hex");
    expect(JSON.parse(sent.stdout)).toMatchObject({ message: { bodySha256 } });
  });
});
