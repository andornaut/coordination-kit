// The Pi extension as Pi loads it, with this process standing in for Pi: each session start starts
// the built CLI's `wake stream`, a wake reaches the session as a user message, `/new` keeps the
// role session and a fork does not.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import coordinationKit from "../../../extensions/pi.ts";
import { CLI, FAST_POLLS } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

const FIRST = "01900000-0000-7000-8000-0000000000a1";
const SECOND = "01900000-0000-7000-8000-0000000000a2";
const FORK = "01900000-0000-7000-8000-0000000000a3";
const WAIT = { interval: 50, timeout: 20_000 };

type Handler = (...args: unknown[]) => void;

/** One session's extension instance, as Pi creates one per session. */
class Pi {
  readonly handlers = new Map<string, Handler>();
  readonly sent: { text: string; options: unknown }[] = [];
  private readonly ws: Workspace;
  private readonly id: string;

  constructor(ws: Workspace, id: string) {
    this.ws = ws;
    this.id = id;
    coordinationKit(this as never);
  }

  on(event: string, handler: Handler): void {
    this.handlers.set(event, handler);
  }

  sendUserMessage(text: string, options: unknown): void {
    this.sent.push({ options, text });
  }

  /** Pi gives no previous session file after `/new` from a session without a turn. */
  start(reason: string): void {
    const ctx = {
      cwd: this.ws.coordinator,
      sessionManager: { getSessionId: () => this.id },
    };
    this.handlers.get("session_start")!({ reason }, ctx);
  }

  shutdown(): void {
    this.handlers.get("session_shutdown")!();
  }
}

function cli(ws: Workspace, args: string[], env: Record<string, string> = {}): unknown {
  const out = execFileSync(process.execPath, [CLI, "--format=json", ...args], {
    cwd: ws.coordinator,
    encoding: "utf8",
    env: { ...ws.baseEnv(), COORDINATION_KIT_ROOT: ws.coordinator, ...env },
  });
  return out === "" ? null : JSON.parse(out);
}

function session(ws: Workspace, address: string): Record<string, unknown> {
  const list = cli(ws, ["session", "list"]) as {
    roles: { address: string; sessions: Record<string, unknown>[] }[];
  };
  return list.roles.find((role) => role.address === address)!.sessions[0]!;
}

describe("Pi extension", () => {
  const workspace = workspaces();
  const sessions: Pi[] = [];
  afterEach(() => {
    for (const pi of sessions.splice(0)) pi.shutdown();
  });

  it("relays wakes and follows /new but not a fork", async () => {
    const ws = workspace();
    vi.stubEnv("COORDINATION_KIT_ROOT", ws.coordinator);
    vi.stubEnv("NODE_OPTIONS", FAST_POLLS);
    const address = `${ws.game}/tech`;
    cli(ws, ["session", "join", address, "--harness", "pi", "--conversation", FIRST]);
    const first = new Pi(ws, FIRST);
    sessions.push(first);
    first.start("startup");
    const proof = {
      conversation: FIRST,
      // The Pi process's own directory, which the launch sets to the checkout.
      cwd: realpathSync(process.cwd()),
      pid: process.pid,
      startTime: expect.stringMatching(/^\d+$/u),
    };
    await vi.waitFor(() => expect(session(ws, address).frontend).toEqual(proof), WAIT);

    const text =
      "Coordination Kit notice: 1 message from coordination-kit/operator. " +
      `Run \`node ${CLI} --root ${ws.coordinator} msg inbox\`, act on ` +
      "requests within your authority and ask the user only for their decisions.";
    const wake = { options: { deliverAs: "steer" }, text };
    cli(ws, ["msg", "send", "--to", address, "--body", "one"]);
    await vi.waitFor(() => expect(first.sent).toEqual([wake]), WAIT);
    // Pi's bash tool commands carry PI_SESSION_ID.
    cli(ws, ["msg", "inbox"], { PI_SESSION_ID: FIRST });
    cli(ws, ["msg", "send", "--to", address, "--body", "two"]);
    await vi.waitFor(() => expect(first.sent).toEqual([wake, wake]), WAIT);

    first.shutdown();
    const renewed = new Pi(ws, SECOND);
    sessions.push(renewed);
    renewed.start("new");
    await vi.waitFor(
      () =>
        expect(session(ws, address)).toMatchObject({
          clearedFrom: [FIRST],
          conversation: SECOND,
          frontend: { ...proof, conversation: SECOND },
        }),
      WAIT,
    );

    renewed.shutdown();
    const fork = new Pi(ws, FORK);
    sessions.push(fork);
    fork.start("fork");
    await vi.waitFor(
      () => expect(session(ws, address)).toMatchObject({ conversation: SECOND, frontend: null }),
      WAIT,
    );
  });
});
