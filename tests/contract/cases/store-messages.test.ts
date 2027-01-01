import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { Channel } from "../lib/claude-fixture.ts";
import { CodexSocket } from "../lib/codex-socket.ts";
import type { Workspace } from "../lib/workspace.ts";

const COORDINATOR = "00000000-0000-4000-8000-0000000000a1";
const TECH = "00000000-0000-4000-8000-0000000000a2";
const ART = "00000000-0000-4000-8000-0000000000a3";
const BODY = "Store contract body.\n";

function configure(ws: Workspace): void {
  ws.writeSessions([
    { conversation: ART, address: `${ws.game}/art`, harness: "codex" },
    { conversation: TECH, address: `${ws.game}/tech`, harness: "claude" },
    { conversation: COORDINATOR, address: "game-coordinator", harness: "claude" },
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

/** The lifecycle as one recipient sees it, with role, session, IDs and times as placeholders. */
async function lifecycle(
  ws: Workspace,
  address: string,
  session: string,
  recipient: Record<string, string>,
  woken: () => Promise<void> = async () => undefined,
) {
  const sender = { CLAUDE_CODE_SESSION_ID: COORDINATOR };
  const key = `review-${address.replace("/", "-")}`;
  const send = [
    "msg",
    "send",
    "--key",
    key,
    "--to",
    address,
    "--body-file",
    "body.txt",
    "--link",
    "work:ck-0017",
  ];
  const sent = await run(ws, sender, send);
  await woken();
  const { id } = sent.message as { id: string };
  const close = ["msg", "close", id];
  const outputs = [
    sent,
    await run(ws, sender, send),
    await run(ws, recipient, ["msg", "list", "--peek"]),
    await run(ws, recipient, ["msg", "list"]),
    await run(ws, recipient, ["msg", "list"]),
    await run(ws, sender, ["msg", "show", id]),
    await run(ws, recipient, close),
    await run(ws, recipient, close),
    await run(ws, sender, ["msg", "show", id]),
    await run(ws, sender, ["msg", "history", address]),
  ];
  return JSON.parse(
    JSON.stringify(outputs)
      .replaceAll(address, "ADDRESS")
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
    const socket = await new CodexSocket(ws).listen();
    socket.on("thread/read", {
      thread: {
        canAcceptDirectInput: true,
        id: ART,
        parentThreadId: null,
        source: "cli",
        status: { type: "idle" },
      },
    });
    socket.on("thread/turns/list", { data: [{ id: "turn-one", status: "completed" }] });
    // Two pages, so the wake has to follow the cursor.
    socket.on("thread/queue/list", ({ cursor }: Record<string, unknown>) =>
      cursor === "next" ? { data: [] } : { data: [], nextCursor: "next" },
    );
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
      // A first look that comes before the wake file announces the message as seq 0.
      const wakes = () => server.channel().filter(({ params }) => params.meta.seq !== "0");
      const announced = () => server.waitFor(() => wakes().length === 1);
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
        { messages: [{ body: BODY, state: "sent" }] },
        { messages: [{ body: BODY, state: "taken", takenBy: "SESSION" }] },
        { messages: [{ body: BODY, state: "taken" }] },
        { message: { body: BODY, id: "ID", state: "taken" }, wake: { outcome: "accepted" } },
        {
          duplicate: false,
          message: { state: "closed" },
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
        seq: expect.any(Number) as number,
        session: "fixture-tech",
      });
      expect(wakes()).toHaveLength(1);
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

  it("reads the body from stdin for --body-file -", async () => {
    const ws = workspace();
    configure(ws);
    const send = ["--format=json", "msg", "send", "--to", ws.game, "--body-file", "-"];
    const sent = await execute(bare(ws, send), { input: BODY });
    expect(sent.code, sent.stderr).toBe(0);
    const bodySha256 = createHash("sha256").update(BODY).digest("hex");
    expect(JSON.parse(sent.stdout)).toMatchObject({ message: { bodySha256 } });
  });

  it("reads a question, its answer and a scope from stdin for -, without the last line feed", async () => {
    const ws = workspace();
    configure(ws);
    const read = async (words: string[], input: string) => {
      const command = bare(ws, ["--format=json", ...words, "-"]);
      // The real Git, which the fake one does not model for a new item.
      Object.assign(command.env, { CLAUDE_CODE_SESSION_ID: TECH, PATH: process.env.PATH });
      const result = await execute(command, { input });
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    const lines = 'Which "one"?\n\n- One\n- Two';
    const opened = await read(["question", "open", "q-1", "--text-file"], `${lines}\n`);
    expect(opened).toMatchObject({ question: { text: lines } });
    const answered = await read(["question", "answer", "q-1", "--text-file"], `It's "two".\n`);
    expect(answered).toMatchObject({ question: { answer: { text: `It's "two".` } } });
    const item = ["work", "new", "game-coordinator:", "--title", "Review", "--scope-file"];
    const { path } = await read(item, `${lines}\n`);
    expect(readFileSync(path as string, "utf8")).toContain(
      `\n## Scope\n\n${lines}\n\n## Decisions\n`,
    );
  });
});
