// Codex app-server control socket and thread naming.
//
// `codex app-server proxy --sock SOCKET` copies stdio bytes to and from the control socket, which
// speaks JSON-RPC in WebSocket text frames. The client upgrades the connection with an HTTP
// request, sends `initialize` and the `initialized` notification, and exchanges bounded requests.
// Server notifications and server requests belong to other clients and are skipped.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

import workspacePackage from "../package.json" with { type: "json" };
import type { CodexThreadNamePort, NameStatus } from "./types.ts";

/** A byte stream to the control socket. */
export interface Transport {
  write: (bytes: Buffer) => void;
  /** Register the handlers for received bytes and for the end of the stream. */
  listen: (data: (bytes: Buffer) => void, end: (error: Error) => void) => void;
  close: () => void;
}

/** No app server answers, so none runs a turn. */
export class CodexUnreachable extends Error {}

/** Open the control socket through `codex app-server proxy`. */
export function codexProxy(socket: string): Transport {
  const child = spawn("codex", ["app-server", "proxy", "--sock", socket], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  return {
    write: (bytes) => child.stdin.write(bytes),
    listen: (data, end) => {
      child.stdout.on("data", data);
      child.on("error", end);
      child.on("exit", (code) =>
        end(new CodexUnreachable(`codex app-server proxy exited ${code}`)),
      );
      child.stdin.on("error", end);
    },
    close: () => {
      child.stdin.destroy();
      child.kill();
    },
  };
}

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const OPCODE = { continuation: 0x0, text: 0x1, close: 0x8, ping: 0x9, pong: 0xa };

export function acceptKey(key: string): string {
  return createHash("sha1")
    .update(key + WEBSOCKET_GUID)
    .digest("base64");
}

export function upgradeRequest(key: string): string {
  return [
    "GET / HTTP/1.1",
    "Host: localhost",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ].join("\r\n");
}

/** One final frame. A client masks its frames; a server does not. */
export function encodeFrame(opcode: number, payload: Buffer, mask?: Buffer): Buffer {
  const length = payload.length;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 0x10000
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigEndian64(length)]);
  if (!mask) {
    return Buffer.concat([head, payload]);
  }
  head[1] = (head[1] ?? 0) | 0x80;
  const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!));
  return Buffer.concat([head, mask, masked]);
}

function bigEndian64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

export interface Frame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** Decode the complete frames at the start of BYTES; `rest` holds an incomplete frame. */
export function decodeFrames(bytes: Buffer): { frames: Frame[]; rest: Buffer } {
  const frames: Frame[] = [];
  let offset = 0;
  for (;;) {
    if (bytes.length - offset < 2) {
      break;
    }
    const first = bytes[offset]!;
    const second = bytes[offset + 1]!;
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (bytes.length - offset < 4) {
        break;
      }
      length = bytes.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (bytes.length - offset < 10) {
        break;
      }
      length = Number(bytes.readBigUInt64BE(offset + 2));
      header = 10;
    }
    const masked = (second & 0x80) !== 0;
    const start = offset + header + (masked ? 4 : 0);
    if (bytes.length < start + length) {
      break;
    }
    let payload = bytes.subarray(start, start + length);
    if (masked) {
      const mask = bytes.subarray(start - 4, start);
      payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!));
    }
    frames.push({ fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload: Buffer.from(payload) });
    offset = start + length;
  }
  return { frames, rest: Buffer.from(bytes.subarray(offset)) };
}

/** A JSON-RPC client over WebSocket frames on a transport. */
class ControlClient {
  private readonly transport: Transport;
  private key = "";
  private buffer: Buffer = Buffer.alloc(0);
  private open = false;
  private fragments: Buffer[] = [];
  private readonly messages: unknown[] = [];
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  private sequence = 0;

  constructor(transport: Transport) {
    this.transport = transport;
    transport.listen(
      (bytes) => this.receive(bytes),
      (error) => this.fail(error),
    );
  }

  private send(opcode: number, payload: Buffer): void {
    if (this.failure) {
      throw this.failure;
    }
    this.transport.write(encodeFrame(opcode, payload, randomBytes(4)));
  }

  fail(error: Error): void {
    this.failure ??= error;
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private receive(bytes: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, bytes]);
    try {
      if (!this.open) {
        const end = this.buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          return;
        }
        this.handshake(this.buffer.subarray(0, end).toString("latin1"));
        this.buffer = Buffer.from(this.buffer.subarray(end + 4));
      }
      const { frames, rest } = decodeFrames(this.buffer);
      this.buffer = rest;
      for (const frame of frames) {
        this.frame(frame);
      }
    } catch (error) {
      this.fail(error as Error);
    }
    this.notify();
  }

  upgrade(): Promise<void> {
    this.key = randomBytes(16).toString("base64");
    this.transport.write(Buffer.from(upgradeRequest(this.key), "latin1"));
    return this.until(() => this.open);
  }

  private handshake(head: string): void {
    const [status = "", ...headers] = head.split("\r\n");
    const accept = headers
      .map((line) => line.split(/:\s*/, 2))
      .find(([name]) => name?.toLowerCase() === "sec-websocket-accept")?.[1];
    if (!/^HTTP\/1\.1 101\b/.test(status) || accept !== acceptKey(this.key)) {
      throw new Error(`control socket refused the WebSocket upgrade: ${status}`);
    }
    this.open = true;
  }

  private frame({ fin, opcode, payload }: Frame): void {
    if (opcode === OPCODE.close) {
      throw new Error("control socket closed the connection");
    }
    if (opcode === OPCODE.ping) {
      this.send(OPCODE.pong, payload);
      return;
    }
    if (opcode !== OPCODE.text && opcode !== OPCODE.continuation) {
      return;
    }
    this.fragments.push(payload);
    if (fin) {
      const text = Buffer.concat(this.fragments).toString("utf8");
      this.fragments = [];
      this.messages.push(JSON.parse(text));
    }
  }

  private async until(ready: () => boolean): Promise<void> {
    while (true) {
      if (this.failure) {
        throw this.failure;
      }
      if (ready()) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  notifyServer(method: string): void {
    this.send(OPCODE.text, Buffer.from(JSON.stringify({ method }), "utf8"));
  }

  async call(method: string, params: unknown): Promise<unknown> {
    this.sequence += 1;
    const id = this.sequence;
    this.send(OPCODE.text, Buffer.from(JSON.stringify({ id, method, params }), "utf8"));
    let response: Record<string, unknown> | undefined;
    const match = () => {
      const index = this.messages.findIndex(
        (message) =>
          message !== null &&
          typeof message === "object" &&
          (message as Record<string, unknown>).id === id &&
          !("method" in message),
      );
      if (index >= 0) {
        response = this.messages.splice(index, 1)[0] as Record<string, unknown>;
      }
      return response !== undefined;
    };
    await this.until(match);
    if (response?.error !== undefined) {
      const { message } = (response.error ?? {}) as { message?: unknown };
      throw new Error(`${method} failed: ${typeof message === "string" ? message : "error"}`);
    }
    return response?.result;
  }
}

/** The thread name in a `thread/read` result: `{thread: {name: string | null, ...}}`. */
export function threadName(result: unknown): string | null {
  const thread = (result as { thread?: { name?: unknown } } | null)?.thread;
  if (thread === null || typeof thread !== "object") {
    throw new Error("thread/read returned no thread");
  }
  const { name } = thread;
  if (name !== null && name !== undefined && typeof name !== "string") {
    throw new Error("thread/read returned an invalid name");
  }
  return name ?? null;
}

/** Open one bounded native exchange. Experimental methods are opt-in for this client only. */
export async function withCodexControl<T>(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  experimentalApi: boolean,
  exchange: (client: Pick<ControlClient, "call">, initialized: unknown) => Promise<T>,
): Promise<T> {
  const transport = open(socket);
  let timer: NodeJS.Timeout | undefined;
  try {
    const client = new ControlClient(transport);
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`no answer from the Codex control socket within ${timeoutMs} ms`);
        client.fail(error);
        reject(error);
      }, timeoutMs);
    });
    const connected = async (): Promise<T> => {
      await client.upgrade();
      const initialized = await client.call("initialize", {
        clientInfo: { name: "workspace-kit", version: workspacePackage.version },
        ...(experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
      });
      client.notifyServer("initialized");
      return exchange(client, initialized);
    };
    return await Promise.race([connected(), deadline]);
  } finally {
    clearTimeout(timer);
    transport.close();
  }
}

/**
 * Set a Codex thread's name unless it already has it. Rejects after `timeoutMs` or on any
 * transport, upgrade or JSON-RPC failure; the transport is closed either way.
 */
export async function nameCodexThread(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  threadId: string,
  name: string,
  verify = false,
): Promise<NameStatus> {
  return withCodexControl(open, timeoutMs, socket, false, async (client) => {
    const read = async () => {
      const result = await client.call("thread/read", { threadId, includeTurns: false });
      if (verify && (result as { thread?: { id?: unknown } } | null)?.thread?.id !== threadId) {
        throw new Error("thread/read did not confirm the exact conversation");
      }
      return threadName(result);
    };
    const current = await read();
    if (current === name) {
      return "unchanged";
    }
    await client.call("thread/name/set", { threadId, name });
    if (verify && (await read()) !== name) {
      throw new Error("Codex thread name did not match after update");
    }
    return "set";
  });
}

/** The default port: name threads through `codex app-server proxy`, within 15 seconds. */
export const codexThreadName: CodexThreadNamePort = (socket, threadId, name, verify) =>
  nameCodexThread(codexProxy, 15000, socket, threadId, name, verify);
