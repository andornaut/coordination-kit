// JSON-RPC over a WebSocket on the local Codex control socket, using only node: builtins.
//
// It connects to ws://localhost/ over the Unix socket, sends
// `initialize` and the `initialized` notification, then matches responses by request id. Server
// notifications and server-initiated requests belong to the existing client and are skipped.
import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { performance } from "node:perf_hooks";

import { isRecord } from "../../core/validate.ts";
import { socketTarget } from "../shared/endpoints.ts";
import { acceptKey, decodeFrames, encodeFrame, MessageAssembler, OPCODE } from "./websocket.ts";

/** Each socket wait is bounded as well as the whole exchange. */
const STEP_MS = 5000;

/** A native refusal. `category` is one of a fixed set, never native text. */
export class RpcError extends Error {
  readonly category: "direct-input-not-allowed" | "rpc-refusal" | "stale-turn";

  constructor(error: unknown) {
    super("native request rejected");
    this.name = "RpcError";
    const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
    this.category = /expectedTurnId.*(?:does not match|mismatch)/i.test(message)
      ? "stale-turn"
      : /direct(?: app[- ]?server)? input (?:is )?not allowed/i.test(message)
        ? "direct-input-not-allowed"
        : "rpc-refusal";
  }
}

/**
 * The control connection closed, refused the upgrade or sent a frame or message that is not
 * JSON-RPC.
 */
class NativeConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeConnectionError";
  }
}

export class NativeTimeout extends Error {
  constructor(what: string) {
    super(`native ${what} deadline`);
    this.name = "NativeTimeout";
  }
}

export interface RpcClient {
  /** Send one request within the client deadline. */
  call(method: string, params: unknown): Promise<unknown>;
  close(): void;
}

interface Handshake {
  readonly key: string;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

function parseMessage(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new NativeConnectionError("native message is not JSON");
  }
}

class Connection implements RpcClient {
  private readonly socket: Socket;
  private readonly deadline: number;
  private readonly assembler: MessageAssembler;
  private readonly messages: string[] = [];
  private buffer: Buffer = Buffer.alloc(0);
  private open = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  private sequence = 0;
  private handshake: Handshake | undefined;

  constructor(deadline: number, socket: Socket) {
    this.deadline = deadline;
    this.socket = socket;
    this.assembler = new MessageAssembler((opcode, payload) => this.sendFrame(opcode, payload));
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new NativeConnectionError("native connection closed")));
  }

  upgrade(): Promise<void> {
    const key = randomBytes(16).toString("base64");
    return new Promise((resolve, reject) => {
      this.handshake = { key, reject, resolve };
      this.socket.write(
        [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
    });
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    try {
      if (!this.open) {
        this.finishHandshake();
      }
      if (this.open) {
        const { frames, rest } = decodeFrames(this.buffer);
        this.buffer = rest;
        const messages = this.assembler.accept(frames);
        if (messages === null) {
          this.fail(new NativeConnectionError("native connection closed"));
          return;
        }
        this.messages.push(...messages);
        this.notify();
      }
    } catch (error) {
      this.fail(
        new NativeConnectionError(error instanceof Error ? error.message : "native frame invalid"),
      );
    }
  }

  private finishHandshake(): void {
    const end = this.buffer.indexOf("\r\n\r\n");
    if (end < 0 || this.handshake === undefined) {
      return;
    }
    const { key, reject, resolve } = this.handshake;
    this.handshake = undefined;
    const head = this.buffer.subarray(0, end).toString("latin1");
    const [status = "", ...headers] = head.split("\r\n");
    this.buffer = Buffer.from(this.buffer.subarray(end + 4));
    const accept = headers
      .map((line) => line.split(/:\s*/, 2))
      .find(([name]) => name?.toLowerCase() === "sec-websocket-accept")?.[1];
    if (!/^HTTP\/1\.1 101\b/.test(status) || accept !== acceptKey(key)) {
      reject(new NativeConnectionError("native upgrade refused"));
      return;
    }
    this.open = true;
    resolve();
  }

  private fail(error: Error): void {
    const failure = this.failure ?? error;
    this.failure = failure;
    if (this.handshake !== undefined) {
      this.handshake.reject(failure);
      this.handshake = undefined;
    }
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    this.socket.write(encodeFrame(true, opcode, payload));
  }

  private remaining(what: string): number {
    const remaining = this.deadline - performance.now();
    if (remaining <= 0) {
      throw new NativeTimeout(what);
    }
    return Math.min(STEP_MS, remaining);
  }

  send(message: unknown): void {
    this.remaining("request");
    if (this.failure !== undefined) {
      throw this.failure;
    }
    this.sendFrame(OPCODE.text, Buffer.from(JSON.stringify(message), "utf8"));
  }

  private async next(): Promise<string> {
    const waitMs = this.remaining("response");
    const queued = this.messages.shift();
    if (queued !== undefined) {
      return queued;
    }
    if (this.failure !== undefined) {
      throw this.failure;
    }
    let timer: NodeJS.Timeout | undefined;
    const woken = await new Promise<boolean>((resolve) => {
      this.wake = () => resolve(true);
      timer = setTimeout(() => resolve(false), waitMs);
    });
    clearTimeout(timer);
    this.wake = undefined;
    if (!woken) {
      throw new NativeTimeout("response");
    }
    return this.next();
  }

  async call(method: string, params: unknown): Promise<unknown> {
    this.remaining("request");
    this.sequence += 1;
    const id = this.sequence;
    this.send({ id, method, params });
    for (;;) {
      // Responses arrive one at a time on one connection.
      // eslint-disable-next-line no-await-in-loop
      const message = parseMessage(await this.next());
      if (typeof message !== "object" || message === null) {
        continue;
      }
      const record = message as Record<string, unknown>;
      if (record.id !== id || "method" in record) {
        continue;
      }
      if ("error" in record) {
        throw new RpcError(record.error);
      }
      return record.result;
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Connect, upgrade and initialize within `deadline` (a performance.now() value). */
export async function connectControl(deadline: number, socketPath: string): Promise<RpcClient> {
  const socket = createConnection({ path: socketTarget(socketPath) });
  const connection = new Connection(deadline, socket);
  try {
    const timeout = Math.max(0, Math.min(STEP_MS, deadline - performance.now()));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      connection.upgrade(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new NativeTimeout("connect")), timeout);
      }),
    ]).finally(() => clearTimeout(timer));
    await connection.call("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "coordination-kit", version: "1" },
    });
    connection.send({ method: "initialized" });
  } catch (error) {
    connection.close();
    throw error;
  }
  return connection;
}
