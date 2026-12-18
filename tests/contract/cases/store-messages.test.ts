import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { CodexSocket } from "../lib/codex-socket.ts";
import { NativeWorld } from "../lib/unblock-native.ts";
import type { Workspace } from "../lib/workspace.ts";

const COORDINATOR = "00000000-0000-4000-8000-0000000000a1";
const TECH = "00000000-0000-4000-8000-0000000000a2";
const ART = "00000000-0000-4000-8000-0000000000a3";
const BODY = "Store contract body.\n";

function configure(ws: Workspace): void {
  ws.writeRegistry({
    harness: "claude",
    revision: 1,
    roles: {
      [`${ws.game}/art`]: { conversations: { codex: ART }, harness: "codex" },
      [`${ws.game}/tech`]: { conversations: { claude: TECH } },
      "delivery-kit": { conversations: {} },
      "game-coordinator": { conversations: { claude: COORDINATOR } },
    },
    schema: 1,
  });
  writeFileSync(join(ws.coordinator, "body.txt"), BODY);
}

async function attempt(ws: Workspace, env: Record<string, string>, words: string[]) {
  const command = impl.bare(ws, words);
  command.env = { ...command.env, ...env };
  return execute(command);
}

async function run(ws: Workspace, env: Record<string, string>, words: string[]) {
  const result = await attempt(ws, env, words);
  expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** The lifecycle as one recipient sees it, with role, IDs and times replaced by placeholders. */
async function lifecycle(ws: Workspace, role: string, recipient: Record<string, string>) {
  const sender = { CLAUDE_CODE_SESSION_ID: COORDINATOR };
  const key = `review-${role.replace("/", "-")}`;
  const send = [
    "msg",
    "send",
    "--key",
    key,
    "--to",
    role,
    "--body-file",
    "body.txt",
    "--link",
    "work=ck-0017",
  ];
  const sent = await run(ws, sender, send);
  const { id } = sent.message as { id: string };
  const work = `${ws.game}:ck-0017`;
  const close = ["msg", "close", id, "--work", work, "--evidence", "commit:abc123"];
  const outputs = [
    sent,
    await run(ws, sender, send),
    await run(ws, recipient, ["msg", "peek"]),
    await run(ws, recipient, ["msg", "inbox"]),
    await run(ws, recipient, ["msg", "inbox"]),
    await run(ws, sender, ["msg", "peek", id]),
    await run(ws, recipient, close),
    await run(ws, recipient, close),
    await run(ws, sender, ["msg", "peek", id]),
    await run(ws, sender, ["msg", "history", role]),
  ];
  return JSON.parse(
    JSON.stringify(outputs)
      .replaceAll(role, "ROLE")
      .replaceAll(id, "ID")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "AT")
      .replace(/"wake":"[0-9a-f-]{36}"/g, '"wake":"WAKE-ID"')
      .replace(/"seq":\d+/g, '"seq":0'),
  ) as unknown;
}

suite("store messages", () => {
  const workspace = workspaces();

  contract("the same lifecycle and output on the Claude and Codex adapters", async () => {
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
    try {
      const claude = await lifecycle(ws, `${ws.game}/tech`, { CLAUDE_CODE_SESSION_ID: TECH });
      const codex = await lifecycle(ws, `${ws.game}/art`, { CODEX_THREAD_ID: ART });
      expect(codex).toEqual(claude);
      expect(claude).toMatchObject([
        { duplicate: false, message: { state: "sent" }, wake: { status: "accepted" } },
        { duplicate: true, wake: { status: "coalesced" } },
        { count: 1, messages: [{ body: BODY, state: "sent" }] },
        { count: 1, messages: [{ body: BODY, state: "delivered" }] },
        { count: 1, messages: [{ body: BODY, state: "delivered" }] },
        { message: { body: BODY, id: "ID", state: "delivered" }, wake: { outcome: "accepted" } },
        {
          duplicate: false,
          message: { evidence: ["commit:abc123"], state: "handled", work: `${ws.game}:ck-0017` },
        },
        { duplicate: true },
        { message: { state: "handled" } },
        {},
      ]);

      // Each adapter woke its recipient once, with the fixed text and no payload.
      const wakeFile = join(
        ws.coordinator,
        ".coordination-kit",
        "wake",
        "roles",
        ws.game,
        "tech.json",
      );
      expect(existsSync(wakeFile)).toBe(true);
      expect(JSON.parse(readFileSync(wakeFile, "utf8"))).toEqual({
        count: 1,
        role: `${ws.game}/tech`,
        schema: 1,
        seq: 1,
      });
      const adds = socket.callsOf("thread/queue/add");
      expect(adds.map((call) => call.params.input)).toEqual([
        [
          {
            text:
              "Coordination Kit notice. Collect your durable inbox with " +
              "`coordination-kit msg inbox`. " +
              "Act now on requests already within your authority. " +
              "Prompt the user only if an action requires their decision.",
            text_elements: [],
            type: "text",
          },
        ],
      ]);
      expect(JSON.stringify(socket.calls)).not.toContain("Store contract body");
      expect(socket.methods().filter((method) => method.startsWith("turn/"))).toEqual([]);
    } finally {
      await socket.close();
    }
  });

  contract("a renamed role keeps its binding and its open messages", async () => {
    const ws = workspace();
    configure(ws);
    const [from, to] = [`${ws.game}/tech`, `${ws.game}/eng`];
    const sender = { CLAUDE_CODE_SESSION_ID: COORDINATOR };
    await run(ws, sender, ["msg", "send", "--to", from, "--body", "Before the rename."]);
    expect(await run(ws, {}, ["rename", from, to])).toMatchObject({
      kind: "role",
      roles: [{ from, to }],
    });
    expect(await run(ws, { CLAUDE_CODE_SESSION_ID: TECH }, ["msg", "inbox"])).toMatchObject({
      messages: [{ body: "Before the rename.", to }],
      role: to,
    });
    const former = await attempt(ws, sender, ["msg", "send", "--to", from, "--body", "x"]);
    expect(former.code).toBe(3);
  });

  contract("refuses a caller whose session binds no role", async () => {
    const ws = workspace();
    configure(ws);
    // Art's Codex ID in the Claude variable binds no role.
    const result = await attempt(ws, { CLAUDE_CODE_SESSION_ID: ART }, [
      "msg",
      "send",
      "--to",
      `${ws.game}/tech`,
      "--body",
      "x",
    ]);
    expect(result).toMatchObject({ code: 3, stderr: '{"error":"caller-unbound"}\n', stdout: "" });
  });

  contract("resolves --default-role for single-role and multi-role apps", async () => {
    const ws = workspace();
    configure(ws);
    const send = (to: string, key: string, ...extra: string[]) => [
      "msg",
      "send",
      "--from",
      "delivery-kit",
      "--key",
      key,
      "--to",
      to,
      ...extra,
      "--body",
      "x",
    ];
    // A single-role app's default role is its only role.
    expect(await run(ws, {}, send("game-coordinator", "single", "--default-role"))).toMatchObject({
      message: { to: "game-coordinator" },
    });
    expect(await run(ws, {}, send(ws.game, "multi", "--default-role"))).toMatchObject({
      message: { to: `${ws.game}/tech` },
    });
    expect(await attempt(ws, {}, send(ws.game, "bare"))).toMatchObject({
      code: 3,
      stderr: expect.stringContaining('"error":"role-ambiguous"') as unknown,
    });
    expect((await attempt(ws, {}, send(`${ws.game}/tech`, "role", "--default-role"))).code).toBe(2);
    // join resolves the same way: the delivery-kit role binds through its app name.
    const joined = await run(
      ws,
      { CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000a4" },
      ["join", "delivery-kit", "--default-role"],
    );
    expect(joined).toMatchObject({ bound: true, role: "delivery-kit" });
  });

  contract("takes a session send and a keyed plain-shell send into one inbox", async () => {
    const ws = workspace();
    configure(ws);
    const fromSession = await run(ws, { CLAUDE_CODE_SESSION_ID: COORDINATOR }, [
      "msg",
      "send",
      "--to",
      `${ws.game}/tech`,
      "--body",
      "From the coordinator.",
    ]);
    expect(fromSession).toMatchObject({
      duplicate: false,
      message: { from: "game-coordinator", senderVerification: "verified", to: `${ws.game}/tech` },
    });
    const keyed = [
      "msg",
      "send",
      "--from",
      "delivery-kit",
      "--key",
      "run-1",
      "--to",
      `${ws.game}/tech`,
      "--body-file",
      "body.txt",
    ];
    const first = await run(ws, {}, keyed);
    expect(first).toMatchObject({
      duplicate: false,
      message: { from: "delivery-kit", senderVerification: "declared" },
    });
    const { id } = first.message as { id: string };
    expect(await run(ws, {}, keyed)).toMatchObject({ duplicate: true, message: { id } });
    expect(await run(ws, { CLAUDE_CODE_SESSION_ID: TECH }, ["msg", "inbox"])).toMatchObject({
      count: 2,
      messages: [
        { body: "From the coordinator.", from: "game-coordinator" },
        { body: BODY, from: "delivery-kit", id },
      ],
      role: `${ws.game}/tech`,
    });
  });

  contract("stores a declared sender's message in a single-app root after init", async () => {
    const ws = workspace();
    execFileSync("git", ["init", "--quiet", ws.repo], {
      env: { HOME: ws.home, PATH: process.env.PATH },
    });
    writeFileSync(join(ws.repo, "report.md"), BODY);
    const inRepo = async (env: Record<string, string>, words: string[]) => {
      const command = impl.bare(ws, ["--root", ws.repo, ...words]);
      return execute({ ...command, cwd: ws.repo, env: { ...command.env, ...env } });
    };
    const ok = async (env: Record<string, string>, words: string[]) => {
      const result = await inRepo(env, words);
      expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    writeFileSync(join(ws.repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect((await inRepo({}, ["init"])).code).toBe(0);
    const session = { CLAUDE_CODE_SESSION_ID: TECH };
    await ok(session, ["join", ws.game]);
    // delivery-kit is neither configured nor registered here: a declared sender label.
    const send = [
      "msg",
      "send",
      "--from",
      "delivery-kit",
      "--to",
      ws.game,
      "--default-role",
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
    expect(await ok(session, ["msg", "peek"])).toMatchObject({
      count: 1,
      messages: [{ body: BODY, from: "delivery-kit", id }],
      role: ws.game,
    });
    expect(await ok({}, send)).toMatchObject({ duplicate: true, message: { id } });
  });
});
