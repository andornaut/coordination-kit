// The connector that Claude Code starts and the wake service, driven as a Claude Code client drives
// them: a wake notification comes only after the initialize handshake.
import { appendFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { bare, channel as channelCommand, CLI, execute, start } from "../lib/adapter.ts";
import { Channel, claudeGame, RECIPIENT } from "../lib/claude-fixture.ts";
import { workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

function wake(ws: Workspace, seq: number, count: number): void {
  const session = "game-coordinator";
  const directory = join(ws.coordinator, ".coordination-kit", "wake");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${session}.json`),
    JSON.stringify({ count, schema: 2, seq, session }),
  );
}

/** Leave a message waiting for the coordinator, without which no wake is announced. */
async function message(ws: Workspace): Promise<void> {
  const send = ["msg", "send", "--to", "game-coordinator", "--body", "Waiting."];
  expect((await execute(bare(ws, ["--root", ws.coordinator, ...send]))).code).toBe(0);
}

describe("Claude connector", () => {
  const workspace = workspaces();

  it("answers initialize and emits a wake only after initialization", async () => {
    const ws = workspace();
    claudeGame(ws);
    const channel = Channel.open(ws);
    channel.initialize();
    await channel.waitFor(() => channel.messages.some((message) => message.id === 1));
    const { result } = channel.messages.find((message) => message.id === 1)!;
    expect(result.capabilities).toEqual({ experimental: { "claude/channel": {} } });
    expect(result.serverInfo).toEqual({ name: "coordination-kit", version: "1" });
    await message(ws);
    wake(ws, 1, 2);
    await channel.collect(300);
    expect(channel.channel()).toEqual([]);
    channel.initialized();
    await channel.waitFor(() => channel.channel().length === 1);
    expect(channel.channel()[0]!.params).toEqual({
      content:
        "Coordination Kit notice: 1 message from coordination-kit/operator. " +
        `Run \`node ${CLI} --root ${ws.coordinator} msg list\`, act on ` +
        "requests within your authority and ask the user only for their decisions.",
      meta: { kind: "wake", seq: "1" },
    });
    expect((await channel.close()).code).toBe(0);
  });

  it("runs the CLI installed at the time, and outlives the service", async () => {
    const ws = workspace();
    claudeGame(ws);
    const dist = join(ws.coordinator, "installed", "dist");
    cpSync(dirname(CLI), dist, { recursive: true });
    const entry = join(dist, "cli.js");
    const channel = Channel.open(ws, entry);
    channel.initialize();
    channel.initialized();
    await message(ws);
    wake(ws, 1, 1);
    await channel.waitFor(() => channel.channel().length === 1);

    // The next run is of the new CLI, without a restart of the connector or the service.
    const runs = join(ws.coordinator, "runs");
    appendFileSync(
      entry,
      `\nprocess.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(runs)}, "run\\n");\n`,
    );
    wake(ws, 2, 1);
    await channel.waitFor(() => channel.channel().length === 2);
    expect(existsSync(runs)).toBe(true);

    // A wake written while no service runs goes out once one is back.
    const show = async () =>
      JSON.parse((await execute(bare(ws, ["service", "show", "--format", "json"]))).stdout) as {
        state: string;
        status: { pid: number; subscriptions: number };
      };
    const before = await show();
    expect(before).toMatchObject({ state: "running", status: { subscriptions: 1 } });
    process.kill(before.status.pid, "SIGKILL");
    await expect.poll(async () => (await show()).state, { timeout: 5000 }).toBe("unreachable");
    wake(ws, 3, 1);
    const service = start(bare(ws, ["service", "run"]));
    onTestFinished(async () => {
      await service.stop();
    });
    await channel.waitFor(() => channel.channel().length === 3);
    expect(channel.channel().at(-1)!.params.meta.seq).toBe("3");
    expect((await channel.close()).code).toBe(0);
  });

  it("holds a wake until its parent leaves a directory", async () => {
    const ws = workspace();
    claudeGame(ws);
    const server = channelCommand(ws, RECIPIENT, ["--hold-in", ws.coordinator]);
    const parent = join(ws.coordinator, "parent.cjs");
    writeFileSync(
      parent,
      'const { spawn } = require("node:child_process");\n' +
        'const server = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit" });\n' +
        'server.on("exit", (code) => process.exit(code));\n' +
        'process.on("SIGUSR2", () => process.chdir("/"));\n',
    );
    const channel = new Channel(ws, {
      ...server,
      argv: [process.execPath, parent, ...server.argv],
    });
    channel.initialize();
    channel.initialized();
    await message(ws);
    wake(ws, 1, 1);
    await channel.collect(1500);
    channel.send({ id: 2, jsonrpc: "2.0", method: "ping" });
    await channel.waitFor(() => channel.messages.some(({ id }) => id === 2));
    expect(channel.channel()).toEqual([]);
    process.kill(channel.resident.child.pid!, "SIGUSR2");
    await channel.waitFor(() => channel.channel().length === 1);
    expect(channel.channel()[0]!.params.meta.seq).toBe("1");
    expect((await channel.close()).code).toBe(0);
  });
});
