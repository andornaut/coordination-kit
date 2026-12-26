import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { Channel } from "../lib/claude-fixture.ts";
import type { Workspace } from "../lib/workspace.ts";

const COORDINATOR = "00000000-0000-4000-8000-0000000000b1";
const TECH = "00000000-0000-4000-8000-0000000000b2";

async function run(ws: Workspace, conversation: string, words: string[]) {
  const command = bare(ws, ["--format=json", ...words]);
  command.env = { ...command.env, CLAUDE_CODE_SESSION_ID: conversation };
  const result = await execute(command);
  expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

interface ListedMessage {
  readonly body: string;
  readonly from: string;
  readonly id: string;
  readonly links: { kind: string; ref: string }[];
  readonly senderVerification: string;
  readonly state: string;
}

describe("wake recovery", () => {
  const workspace = workspaces();

  it("reports a role whose wakes keep failing to the root project's role", async () => {
    const ws = workspace();
    const tech = `${ws.game}/tech`;
    ws.writeSessions([
      { conversation: COORDINATOR, address: "game-coordinator", harness: "claude" },
      { conversation: TECH, address: tech, harness: "claude" },
    ]);
    const server = await Channel.serve(ws, TECH, "fixture-tech");
    onTestFinished(async () => {
      await server.close();
    });
    // A directory where the session's wake file belongs makes each Claude wake fail.
    mkdirSync(join(ws.coordinator, ".coordination-kit", "wake", "fixture-tech.json"), {
      recursive: true,
    });
    const send = (n: number) =>
      run(ws, COORDINATOR, [
        "msg",
        "send",
        "--key",
        `message-${n}`,
        "--to",
        tech,
        "--body",
        `Hello ${n}.`,
      ]);
    const sent = [await send(1), await send(2), await send(3)];
    expect(sent.map(({ wake }) => (wake as { status: string }).status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    const listed = (await run(ws, COORDINATOR, ["msg", "list"])) as {
      messages: ListedMessage[];
    };
    expect(listed.messages).toMatchObject([
      { from: "coordination-kit/watchdog", senderVerification: "verified", state: "taken" },
    ]);
    expect(listed.messages[0]!.body).toContain(`Wakes for ${tech} keep failing`);
    const { id } = sent[1]!.message as { id: string };
    expect(await run(ws, COORDINATOR, ["msg", "show", id])).toMatchObject({
      message: { body: "Hello 2.", id, state: "sent" },
      wake: { outcome: "failed" },
    });
  });
});
