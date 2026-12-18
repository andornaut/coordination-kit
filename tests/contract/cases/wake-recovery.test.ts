import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

const COORDINATOR = "00000000-0000-4000-8000-0000000000b1";
const TECH = "00000000-0000-4000-8000-0000000000b2";

async function run(ws: Workspace, conversation: string, words: string[]) {
  const command = impl.bare(ws, words);
  command.env = { ...command.env, CLAUDE_CODE_SESSION_ID: conversation };
  const result = await execute(command);
  expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

interface InboxMessage {
  readonly body: string;
  readonly from: string;
  readonly id: string;
  readonly links: { kind: string; ref: string }[];
  readonly senderVerification: string;
  readonly state: string;
}

suite("wake recovery", () => {
  const workspace = workspaces();

  contract("reports a role whose wakes keep failing to the root app's role", async () => {
    const ws = workspace();
    const tech = `${ws.game}/tech`;
    ws.writeRegistry({
      harness: "claude",
      revision: 1,
      roles: {
        "game-coordinator": { conversations: { claude: COORDINATOR } },
        [tech]: { conversations: { claude: TECH } },
      },
      schema: 1,
    });
    // A directory where the role's wake file belongs makes each Claude wake fail.
    mkdirSync(join(ws.coordinator, ".coordination-kit", "wake", "roles", ws.game, "tech.json"), {
      recursive: true,
    });
    const send = (n: number) =>
      run(ws, COORDINATOR, [
        "msg",
        "send",
        "--key",
        `original-${n}`,
        "--to",
        tech,
        "--body",
        `Original ${n}.`,
      ]);
    const sent = [await send(1), await send(2), await send(3)];
    expect(sent.map(({ wake }) => (wake as { status: string }).status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    const inbox = (await run(ws, COORDINATOR, ["msg", "inbox"])) as { messages: InboxMessage[] };
    expect(inbox.messages).toMatchObject([
      { from: "coordination-kit/watchdog", senderVerification: "verified", state: "delivered" },
    ]);
    expect(inbox.messages[0]!.body).toContain(`Wakes for ${tech} keep failing`);
    const { id } = sent[1]!.message as { id: string };
    expect(await run(ws, COORDINATOR, ["msg", "peek", id])).toMatchObject({
      message: { body: "Original 2.", id, state: "sent" },
      wake: { outcome: "failed" },
    });
  });
});
