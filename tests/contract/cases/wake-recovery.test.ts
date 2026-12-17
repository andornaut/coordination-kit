import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

const COORDINATOR = "00000000-0000-4000-8000-0000000000b1";
const TECH = "00000000-0000-4000-8000-0000000000b2";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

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
}

suite("wake recovery", () => {
  const workspace = workspaces();

  contract(
    "reports a role whose wakes keep failing to the route recipient once per pull",
    async () => {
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
      ws.writeRoute({
        host: ws.game,
        recipient: "game-coordinator",
        schema: 3,
        state: "active",
        targets: [],
      });
      // A directory where the role's wake file belongs makes each Claude wake fail.
      const wakes = join(ws.coordinator, ".coordination-kit", "wake", "roles");
      mkdirSync(join(wakes, ws.game, "tech.json"), { recursive: true });
      const send = (n: number) =>
        run(ws, COORDINATOR, ["msg", "send", uuid(n), "--to", tech, "--body", `Original ${n}.`]);
      const reports = async () => {
        const inbox = (await run(ws, COORDINATOR, ["msg", "inbox", "--all", "--include-body"])) as {
          messages: InboxMessage[];
        };
        return inbox.messages.filter(({ from }) => from === "delivery-kit");
      };

      const sent = [await send(1), await send(2), await send(3)];
      const failed = sent.map(({ wake }) => wake as { status: string; evidence: { wake: string } });
      expect(failed.map(({ status }) => status)).toEqual(["failed", "failed", "failed"]);
      const first = await reports();
      expect(first).toHaveLength(1);
      expect(first[0]!.body).toContain(`Wakes for ${tech} keep failing: 3 guarded or failed`);
      expect(first[0]!.body).toContain(`Unread messages: ${uuid(1)}, ${uuid(2)}, ${uuid(3)}.`);
      expect(first[0]!.links).toEqual(
        expect.arrayContaining([
          { kind: "event-kind", ref: "wake-failure-report" },
          ...failed.map(({ evidence }) => ({ kind: "wake", ref: evidence.wake })),
        ]),
      );
      // The report woke the coordinator through its own wake file.
      const coordinatorWake = join(wakes, "game-coordinator.json");
      expect(existsSync(coordinatorWake)).toBe(true);
      expect(JSON.parse(readFileSync(coordinatorWake, "utf8"))).toMatchObject({ seq: 1 });

      await send(4);
      expect(await reports()).toHaveLength(1);

      expect(await run(ws, TECH, ["msg", "inbox"])).toMatchObject({ delivered: 4 });
      await send(5);
      await send(6);
      expect(await reports()).toHaveLength(1);
      await send(7);
      const second = await reports();
      expect(second).toHaveLength(2);
      expect(second[1]!.id).not.toBe(first[0]!.id);
      expect(second[1]!.body).toContain(`Unread messages: ${uuid(5)}, ${uuid(6)}, ${uuid(7)}.`);
    },
  );
});
