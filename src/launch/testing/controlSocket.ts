import assert from "node:assert/strict";

import { acceptKey, decodeFrames, encodeFrame, OPCODE } from "../../adapters/codex/websocket.ts";
import type { Transport } from "../codex/threadName.ts";

type Reply = (message: Record<string, unknown>) => unknown[] | undefined;

/**
 * A control socket double: it answers the WebSocket upgrade, requires masked client frames and
 * answers each JSON-RPC request with the server frames REPLY returns. It records every client
 * message and frame opcode.
 */
export function controlSocket(reply: Reply, options: { accept?: string } = {}) {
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
          : encodeFrame(false, OPCODE.text, Buffer.from(JSON.stringify(frame), "utf8")),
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
