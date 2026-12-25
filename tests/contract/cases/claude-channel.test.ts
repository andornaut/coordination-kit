// The stdio MCP wake server, driven as a Claude Code client drives it: it answers the
// initialize handshake and emits a wake notification only after initialization.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { bare, channel as channelCommand, CLI, execute } from "../lib/adapter.ts";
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

describe("wake serve server", () => {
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
        `Run \`node ${CLI} --root ${ws.coordinator} msg inbox\`, act on ` +
        "requests within your authority and ask the user only for their decisions.",
      meta: { kind: "wake", seq: "1" },
    });
    expect((await channel.close()).code).toBe(0);
  });

  it("replaces itself with a newly installed CLI on the same connection", async () => {
    const ws = workspace();
    claudeGame(ws);
    const entry = join(ws.coordinator, "installed", "dist", "cli.js");
    mkdirSync(dirname(entry), { recursive: true });
    const install = (text: string) => {
      writeFileSync(entry, text);
      return createHash("sha256").update(text).digest("hex");
    };
    const built = readFileSync(CLI, "utf8");
    const status = () =>
      JSON.parse(
        readFileSync(
          join(ws.coordinator, ".coordination-kit/wake/game-coordinator.server.json"),
          "utf8",
        ),
      ) as Record<string, unknown>;
    const first = install(built);
    const channel = Channel.open(ws, entry);
    const { pid } = channel.resident.child;
    channel.initialize();
    await channel.waitFor(() => channel.messages.some((message) => message.id === 1));
    channel.initialized();
    await message(ws);
    wake(ws, 1, 1);
    await channel.waitFor(() => channel.channel().length === 1);
    expect(status()).toMatchObject({ distSha256: first, pid, replaces: true });

    // An install that does not run leaves the server serving.
    const tried = join(ws.coordinator, "tried");
    install(
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(tried)}, "");\n` +
        "throw new Error('broken');\n",
    );
    await channel.waitFor(() => existsSync(tried));
    wake(ws, 2, 1);
    await channel.waitFor(() => channel.channel().length === 2);
    expect(status()).toMatchObject({ distSha256: first });

    // The next one records each program that it runs as, with the state it inherited.
    const runs = join(ws.coordinator, "runs");
    const next = install(
      `${built}\nprocess.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(runs)}, ` +
        "JSON.stringify([process.argv.slice(2), process.env.COORDINATION_KIT_WAKE_STATE ?? null])" +
        ' + "\\n");\n',
    );
    wake(ws, 3, 1);
    await channel.waitFor(() => status().distSha256 === next);
    expect(status()).toMatchObject({ pid });
    channel.send({ id: 2, jsonrpc: "2.0", method: "ping" });
    await channel.waitFor(() => channel.messages.some((message) => message.id === 2));
    // Two wakes between polls are announced as one, so the third must be out before the fourth.
    await channel.waitFor(() => channel.channel().length === 3);
    wake(ws, 4, 1);
    await channel.waitFor(() => channel.channel().at(-1)!.params.meta.seq === "4");
    // No second handshake was needed and no wake was repeated.
    expect(channel.channel().map(({ params }) => params.meta.seq)).toEqual(["1", "2", "3", "4"]);
    expect((await channel.close()).code).toBe(0);
    // Each check of the replaced server read the store in a child of its own.
    const checks = readFileSync(runs, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as [string[], string | null])
      .filter(([args]) => args.includes("waiting-senders"));
    expect(checks.length).toBeGreaterThan(0);
    for (const check of checks) {
      expect(check).toEqual([
        ["--root", ws.coordinator, "waiting-senders", "game-coordinator", "game-coordinator"],
        null,
      ]);
    }
  });

  it("holds a wake until its parent leaves a directory, also through a replacement", async () => {
    const ws = workspace();
    claudeGame(ws);
    const entry = join(ws.coordinator, "installed", "dist", "cli.js");
    mkdirSync(dirname(entry), { recursive: true });
    const built = readFileSync(CLI, "utf8");
    writeFileSync(entry, built);
    const server = channelCommand(ws, RECIPIENT, ["--hold-in", ws.coordinator], entry);
    const parent = join(ws.coordinator, "parent.cjs");
    writeFileSync(
      parent,
      'const { spawn } = require("node:child_process");\n' +
        'const server = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit" });\n' +
        'server.on("exit", (code) => process.exit(code));\n' +
        'process.on("SIGUSR2", () => process.chdir("/"));\n',
    );
    const channel = new Channel({ ...server, argv: [process.execPath, parent, ...server.argv] });
    const file = join(ws.coordinator, ".coordination-kit/wake/game-coordinator.server.json");
    const digest = () =>
      existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as { distSha256: string }).distSha256
        : undefined;
    channel.initialize();
    channel.initialized();
    await message(ws);
    wake(ws, 1, 1);
    await channel.waitFor(() => digest() !== undefined);
    const first = digest();
    appendFileSync(entry, "// next\n");
    await channel.waitFor(() => digest() !== first);
    await channel.collect(700);
    channel.send({ id: 2, jsonrpc: "2.0", method: "ping" });
    await channel.waitFor(() => channel.messages.some(({ id }) => id === 2));
    expect(channel.channel()).toEqual([]);
    process.kill(channel.resident.child.pid!, "SIGUSR2");
    await channel.waitFor(() => channel.channel().length === 1);
    expect(channel.channel()[0]!.params.meta.seq).toBe("1");
    expect((await channel.close()).code).toBe(0);
  });
});
