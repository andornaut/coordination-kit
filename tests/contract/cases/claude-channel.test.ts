// The stdio MCP channel server, driven as a Claude Code client drives it: it answers the
// initialize handshake and emits a wake notification only after initialization.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import { Channel, claudeGame } from "../lib/claude-fixture.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

function wake(ws: Workspace, seq: number, count: number): void {
  const role = "game-coordinator";
  const directory = join(ws.coordinator, ".coordination-kit", "wake", "roles");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${role}.json`), JSON.stringify({ count, role, schema: 1, seq }));
}

suite("wake channel server", () => {
  const workspace = workspaces();

  contract("answers initialize and emits a wake only after initialization", async () => {
    const ws = workspace();
    claudeGame(ws);
    const channel = Channel.open(ws);
    channel.initialize();
    await channel.waitFor(() => channel.messages.some((message) => message.id === 1));
    const { result } = channel.messages.find((message) => message.id === 1)!;
    expect(result.capabilities).toEqual({ experimental: { "claude/channel": {} } });
    expect(result.serverInfo).toEqual({ name: "coordination-kit", version: "1" });
    wake(ws, 1, 2);
    await channel.collect(300);
    expect(channel.channel()).toEqual([]);
    channel.initialized();
    await channel.waitFor(() => channel.channel().length === 1);
    expect(channel.channel()[0]!.params).toEqual({
      content:
        "Coordination Kit notice. Collect your durable inbox with " +
        "`coordination-kit msg inbox`. " +
        "Act now on requests already within your authority. " +
        "Prompt the user only if an action requires their decision.",
      meta: { kind: "wake", seq: "1" },
    });
    expect((await channel.close()).code).toBe(0);
  });
});
