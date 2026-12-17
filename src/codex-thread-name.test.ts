import assert from "node:assert/strict";

import { test } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import {
  acceptKey,
  decodeFrames,
  encodeFrame,
  nameCodexThread,
  OPCODE,
  type Transport,
} from "./codex-thread-name.ts";

const socket = "/run/codex/control.sock";
const threadId = "019a0000-0000-7000-8000-000000000001";

type Reply = (message: Record<string, unknown>) => unknown[] | undefined;

/**
 * A control socket double: it answers the WebSocket upgrade, requires masked client frames and
 * answers each JSON-RPC request with the server frames REPLY returns. It records every client
 * message and frame opcode.
 */
function controlSocket(reply: Reply, options: { accept?: string } = {}) {
  const messages: Record<string, unknown>[] = [];
  const opcodes: number[] = [];
  let receive: (bytes: Buffer) => void = () => {};
  let upgraded = false;
  let pending: Buffer = Buffer.alloc(0);
  let closed = false;
  const send = (frames: unknown[]) => {
    // Deliver each reply in two chunks so the client must buffer partial frames.
    const bytes = Buffer.concat(
      frames.map((frame) =>
        Buffer.isBuffer(frame)
          ? frame
          : encodeFrame(OPCODE.text, Buffer.from(JSON.stringify(frame), "utf8")),
      ),
    );
    const middle = Math.floor(bytes.length / 2);
    queueMicrotask(() => {
      receive(bytes.subarray(0, middle));
      receive(bytes.subarray(middle));
    });
  };
  const transport: Transport = {
    write: (bytes) => {
      if (!upgraded) {
        const request = bytes.toString("latin1");
        const key = /Sec-WebSocket-Key: (\S+)/.exec(request)?.[1] ?? "";
        assert.match(request, /^GET \/ HTTP\/1\.1\r\n/);
        assert.match(request, /\r\nUpgrade: websocket\r\n/);
        assert.match(request, /\r\nSec-WebSocket-Version: 13\r\n\r\n$/);
        upgraded = true;
        const head = [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${options.accept ?? acceptKey(key)}`,
          "",
          "",
        ].join("\r\n");
        queueMicrotask(() => receive(Buffer.from(head, "latin1")));
        return;
      }
      assert.equal((bytes[1] ?? 0) & 0x80, 0x80, "client frames are masked");
      pending = Buffer.concat([pending, bytes]);
      const { frames, rest } = decodeFrames(pending);
      pending = rest;
      for (const frame of frames) {
        opcodes.push(frame.opcode);
        if (frame.opcode !== OPCODE.text) {
          continue;
        }
        const message = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        messages.push(message);
        const frames = reply(message);
        if (frames) {
          send(frames);
        }
      }
    },
    listen: (data) => {
      receive = data;
    },
    close: () => {
      closed = true;
    },
  };
  return { transport, messages, opcodes, closed: () => closed };
}

// Responses shaped like InitializeResponse and ThreadReadResponse of codex-cli 0.174's
// `codex app-server generate-json-schema`.
const initialized = {
  userAgent: "workspace-kit/0.174.0 (Linux; x86_64)",
  codexHome: "/home/user/.codex",
  platformFamily: "unix",
  platformOs: "linux",
};
const thread = (name: string | null) => ({
  thread: {
    id: threadId,
    sessionId: threadId,
    name,
    preview: "",
    ephemeral: false,
    cwd: "/ada/.worktrees/tech",
    turns: [],
  },
});

function codexServer(name: string | null) {
  return controlSocket((message) => {
    const { id, method } = message;
    if (method === "initialize") {
      return [{ id, result: initialized }];
    }
    if (method === "thread/read") {
      // Notifications, server requests and pings arrive between requests and responses.
      return [
        { method: "thread/status/changed", params: { threadId } },
        { id: "server-1", method: "item/tool/requestUserInput", params: {} },
        encodeFrame(OPCODE.ping, Buffer.from("ping")),
        { id, result: thread(name) },
      ];
    }
    if (method === "thread/name/set") {
      return [{ id, result: {} }];
    }
    return undefined;
  });
}

// The client messages of ClientRequest (initialize, thread/read, thread/name/set) and
// ClientNotification (initialized) in the generated schema.
const handshake = [
  {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "workspace-kit", version: workspacePackage.version } },
  },
  { method: "initialized" },
  { id: 2, method: "thread/read", params: { threadId, includeTurns: false } },
];

test("a thread with another name gets the session name through thread/name/set", async () => {
  for (const current of [null, "old-name"]) {
    const server = codexServer(current);
    assert.equal(
      // eslint-disable-next-line no-await-in-loop
      await nameCodexThread(() => server.transport, 1000, socket, threadId, "ada-tech"),
      "set",
    );
    assert.deepEqual(server.messages, [
      ...handshake,
      { id: 3, method: "thread/name/set", params: { threadId, name: "ada-tech" } },
    ]);
    assert.ok(server.opcodes.includes(OPCODE.pong), "a ping is answered");
    assert.equal(server.closed(), true);
  }
});

test("a thread that already has the name is left alone", async () => {
  const server = codexServer("ada-tech");
  assert.equal(
    await nameCodexThread(() => server.transport, 1000, socket, threadId, "ada-tech"),
    "unchanged",
  );
  assert.deepEqual(server.messages, handshake);
  assert.equal(server.closed(), true);
});

test("a JSON-RPC error, a refused upgrade or silence rejects and closes the transport", async () => {
  const refusing = controlSocket(({ id, method }) =>
    method === "initialize"
      ? [{ id, result: initialized }]
      : method === "thread/read"
        ? [{ id, error: { code: -32600, message: `no rollout found for thread id ${threadId}` } }]
        : undefined,
  );
  await assert.rejects(
    nameCodexThread(() => refusing.transport, 1000, socket, threadId, "ada-tech"),
    /thread\/read failed: no rollout found for thread id/,
  );
  assert.equal(refusing.closed(), true);

  const impostor = controlSocket(() => undefined, { accept: "wrong" });
  await assert.rejects(
    nameCodexThread(() => impostor.transport, 1000, socket, threadId, "ada-tech"),
    /refused the WebSocket upgrade/,
  );

  const silent = controlSocket(() => undefined);
  await assert.rejects(
    nameCodexThread(() => silent.transport, 20, socket, threadId, "ada-tech"),
    /no answer from the Codex control socket within 20 ms/,
  );
  assert.equal(silent.closed(), true);
});

test("frames round-trip with 7-bit, 16-bit and 64-bit lengths, masked or not", () => {
  for (const length of [0, 125, 126, 65535, 65536]) {
    const payload = Buffer.alloc(length, 0x61);
    for (const mask of [undefined, Buffer.from([1, 2, 3, 4])]) {
      const frame = encodeFrame(OPCODE.text, payload, mask);
      const { frames, rest } = decodeFrames(Buffer.concat([frame, frame.subarray(0, 1)]));
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.fin, true);
      assert.equal(frames[0]?.opcode, OPCODE.text);
      assert.ok(frames[0]?.payload.equals(payload));
      assert.equal(rest.length, 1);
    }
  }
});
