// The Pi extension as Pi loads it, with this process standing in for Pi: each session start starts
// the built CLI's `harness wakes`, a wake reaches the session as a user message, `/new` keeps the
// crew session and a fork does not.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import coordinationKit from "../../../extensions/pi.ts";
import { CLI } from "../lib/adapter.ts";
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
  readonly sent: { text: string; options?: unknown }[] = [];
  idle = true;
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

  sendUserMessage(text: string, options?: unknown): void {
    this.sent.push(options === undefined ? { text } : { options, text });
  }

  start(reason: string, previous?: string): void {
    const ctx = {
      cwd: this.ws.coordinator,
      isIdle: () => this.idle,
      sessionManager: { getSessionId: () => this.id },
    };
    const previousSessionFile =
      previous === undefined ? undefined : `/sessions/2026-12-22T00-00-00-000Z_${previous}.jsonl`;
    this.handlers.get("session_start")!({ previousSessionFile, reason }, ctx);
  }

  shutdown(): void {
    this.handlers.get("session_shutdown")!();
  }
}

function cli(ws: Workspace, args: string[], env: Record<string, string> = {}): unknown {
  const out = execFileSync(process.execPath, [CLI, ...args], {
    cwd: ws.coordinator,
    encoding: "utf8",
    env: { ...ws.baseEnv(), COORDINATION_KIT_ROOT: ws.coordinator, ...env },
  });
  return out === "" ? null : JSON.parse(out);
}

function session(ws: Workspace, crew: string): Record<string, unknown> {
  const list = cli(ws, ["crew", "list"]) as {
    crews: { address: string; sessions: Record<string, unknown>[] }[];
  };
  return list.crews.find(({ address }) => address === crew)!.sessions[0]!;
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
    const crew = `${ws.game}/tech`;
    cli(ws, ["crew", "join", crew, "--harness", "pi", "--conversation", FIRST]);
    const first = new Pi(ws, FIRST);
    sessions.push(first);
    first.start("startup");
    const proof = {
      conversation: FIRST,
      // The Pi process's own directory, which Workspace Kit sets to the checkout.
      cwd: realpathSync(process.cwd()),
      pid: process.pid,
      startTime: expect.stringMatching(/^\d+$/u),
    };
    await vi.waitFor(() => expect(session(ws, crew).frontend).toEqual(proof), WAIT);

    const text =
      `Coordination Kit notice: run \`node ${CLI} --root ${ws.coordinator} msg inbox\`, act on ` +
      "requests within your authority and ask the user only for their decisions.";
    cli(ws, ["msg", "send", "--to", crew, "--body", "one"]);
    await vi.waitFor(() => expect(first.sent).toEqual([{ text }]), WAIT);
    // Pi's bash tool commands carry PI_SESSION_ID.
    cli(ws, ["msg", "inbox"], { PI_SESSION_ID: FIRST });
    first.idle = false;
    cli(ws, ["msg", "send", "--to", crew, "--body", "two"]);
    await vi.waitFor(
      () => expect(first.sent.at(-1)).toEqual({ options: { deliverAs: "followUp" }, text }),
      WAIT,
    );

    first.shutdown();
    const renewed = new Pi(ws, SECOND);
    sessions.push(renewed);
    renewed.start("new", FIRST);
    await vi.waitFor(
      () =>
        expect(session(ws, crew)).toMatchObject({
          clearedFrom: [FIRST],
          conversation: SECOND,
          frontend: { ...proof, conversation: SECOND },
        }),
      WAIT,
    );

    renewed.shutdown();
    const fork = new Pi(ws, FORK);
    sessions.push(fork);
    fork.start("fork", SECOND);
    await vi.waitFor(
      () => expect(session(ws, crew)).toMatchObject({ conversation: SECOND, frontend: null }),
      WAIT,
    );
  });
});
