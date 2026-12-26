// Codex app-server control socket and thread naming.
//
// `codex app-server proxy --sock SOCKET` copies stdio bytes to and from the control socket, which
// speaks JSON-RPC in WebSocket text frames. The client upgrades the connection with an HTTP
// request, sends `initialize` and the `initialized` notification, and exchanges bounded requests.
// Server notifications and server requests belong to other clients and are skipped.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

import workspacePackage from "../../../package.json" with { type: "json" };
import {
  acceptKey,
  decodeFrames,
  encodeFrame,
  MessageAssembler,
  OPCODE,
} from "../../adapters/codex/websocket.ts";
import { isRecord } from "../../core/validate.ts";
import type { CodexThreadNamePort, NameStatus } from "../types.ts";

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

function upgradeRequest(key: string): string {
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

/** A JSON-RPC client over WebSocket frames on a transport. */
class ControlClient {
  private readonly transport: Transport;
  private key = "";
  private buffer: Buffer = Buffer.alloc(0);
  private open = false;
  private readonly assembler = new MessageAssembler((opcode, payload) =>
    this.send(opcode, payload),
  );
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
    this.transport.write(encodeFrame(true, opcode, payload));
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
      const texts = this.assembler.accept(frames);
      if (texts === null) {
        throw new Error("control socket closed the connection");
      }
      this.messages.push(...texts.map((text): unknown => JSON.parse(text)));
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
        (message) => isRecord(message) && message.id === id && !("method" in message),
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
function threadName(result: unknown): string | null {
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
        clientInfo: { name: "coordination-kit", version: workspacePackage.version },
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
