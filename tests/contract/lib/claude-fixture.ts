// Helpers for Claude channel cases: identities, a Claude-harness game and an MCP channel client.
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  channel,
  type Command,
  type Resident,
  type Result,
  start,
  wakeService,
} from "./adapter.ts";
import type { Json } from "./json.ts";
import type { Workspace } from "./workspace.ts";

export const RECIPIENT = "00000000-0000-4000-8000-000000000001";
const ARCHIE = "00000000-0000-4000-8000-000000000002";
const CHIBI = "00000000-0000-4000-8000-000000000003";

/** A Claude game whose coordinator role has the session RECIPIENT. */
export function claudeGame(ws: Workspace): void {
  ws.updateCoordinatorConfig({
    projects: {
      ...(ws.coordinatorConfig().projects as Record<string, unknown>),
      "archie-tech": { path: ".", short: "archie" },
      "chibi-tech": { path: ".", short: "chibi" },
    },
  });
  ws.writeSessions([
    { conversation: RECIPIENT, address: "game-coordinator", harness: "claude" },
    { conversation: ARCHIE, address: "archie-tech", harness: "claude" },
    { conversation: CHIBI, address: "chibi-tech", harness: "claude" },
  ]);
}

export type Message = Json;

/** The stdio MCP channel consumer, driven as a Claude Code client would drive it. */
export class Channel {
  readonly resident: Resident;
  readonly messages: Message[] = [];
  private buffer = "";

  constructor(ws: Workspace, command: Command) {
    wakeService(ws);
    this.resident = start(command);
    this.resident.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString();
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.messages.push(JSON.parse(line) as Message);
      }
    });
  }

  /** A connector launched by the coordinator's session. */
  static open(ws: Workspace, cli?: string): Channel {
    return new Channel(ws, channel(ws, RECIPIENT, [], cli));
  }

  /** An initialized connector of the session `name`, once it records that it runs. */
  static async serve(ws: Workspace, conversation: string, name: string): Promise<Channel> {
    const server = new Channel(ws, channel(ws, conversation, []));
    server.initialize();
    server.initialized();
    const status = join(ws.coordinator, ".coordination-kit", "wake", `${name}.connection.json`);
    await server.waitFor(() => existsSync(status));
    return server;
  }

  send(message: Message): void {
    this.resident.child.stdin.write(JSON.stringify(message) + "\n");
  }

  initialize(protocolVersion = "2025-06-18"): void {
    this.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion, capabilities: {} },
    });
  }

  initialized(): void {
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  channel(): Message[] {
    return this.messages.filter((m) => m.method === "notifications/claude/channel");
  }

  async waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    await this.resident.until(predicate, timeoutMs);
  }

  async collect(ms: number): Promise<Message[]> {
    await new Promise((r) => setTimeout(r, ms));
    return this.messages;
  }

  /** Close stdin (end of session) and wait for a clean exit. */
  async close(): Promise<Result> {
    this.resident.child.stdin.end();
    const timer = setTimeout(() => void this.resident.stop(), 5_000);
    const result = await this.resident.done;
    clearTimeout(timer);
    return result;
  }
}
