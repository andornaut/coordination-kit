import { describe, expect, it } from "vitest";

import { recipientInput, sendNotice } from "./queue.ts";
import { NativeTimeout, type RpcClient, RpcError } from "./rpc.ts";

const message = {
  recipient: "00000000-0000-4000-8000-000000000001",
  requestId: "stable-request",
  text: " exact\nmessage \n",
};

/** A client whose queue add answers with `add`, recording each call. */
function client(add: (params: Record<string, unknown>) => unknown) {
  const calls: { method: string; params: unknown }[] = [];
  const rpc: RpcClient = {
    call: (method, params) => {
      calls.push({ method, params });
      return Promise.resolve().then(() => add(params as Record<string, unknown>));
    },
    close() {},
  };
  return { calls, rpc };
}

const echo = (params: Record<string, unknown>) => ({
  queuedSubmission: {
    clientUserMessageId: params.clientUserMessageId,
    id: "native-queue-id",
    input: params.input,
  },
});

describe("sendNotice", () => {
  it("queues the text once and accepts only the exact echo of the request", async () => {
    const accepted = client(echo);
    expect(await sendNotice(accepted.rpc, null, message)).toEqual({
      detail: null,
      outcome: "accepted",
    });
    expect(accepted.calls).toEqual([
      {
        method: "thread/queue/add",
        params: {
          clientUserMessageId: message.requestId,
          input: [{ text: message.text, text_elements: [], type: "text" }],
          threadId: message.recipient,
        },
      },
    ]);
    const other = client((params) => echo({ ...params, clientUserMessageId: "other" }));
    expect(await sendNotice(other.rpc, null, message)).toEqual({
      detail: "binding-mismatch",
      outcome: "ambiguous",
    });
  });

  it("reports a native refusal as failed and an unclear outcome as ambiguous", async () => {
    const refused = client(() => {
      throw new RpcError({ code: -32601, message: "unknown method" });
    });
    expect(await sendNotice(refused.rpc, null, message)).toEqual({
      detail: "rpc-refusal",
      outcome: "failed",
    });
    for (const error of [new NativeTimeout("response"), new Error("socket closed")]) {
      const unclear = client(() => {
        throw error;
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await sendNotice(unclear.rpc, null, message)).toEqual({
        detail: "transport-unavailable",
        outcome: "ambiguous",
      });
      expect(unclear.calls).toHaveLength(1);
    }
  });

  it("steers the running turn and queues the text only when Codex refuses that", async () => {
    const turn = "turn-1";
    const steered = client(() => ({ turnId: turn }));
    expect(await sendNotice(steered.rpc, turn, message)).toEqual({
      detail: null,
      outcome: "accepted",
    });
    expect(steered.calls).toEqual([
      {
        method: "turn/steer",
        params: {
          clientUserMessageId: message.requestId,
          expectedTurnId: turn,
          input: [{ text: message.text, text_elements: [], type: "text" }],
          threadId: message.recipient,
        },
      },
    ]);
    const ended = client((params) => {
      if ("expectedTurnId" in params) {
        throw new RpcError({ message: "no active turn to steer" });
      }
      return echo(params);
    });
    expect(await sendNotice(ended.rpc, turn, message)).toEqual({
      detail: null,
      outcome: "accepted",
    });
    expect(ended.calls.map(({ method }) => method)).toEqual(["turn/steer", "thread/queue/add"]);
  });

  it("never queues a notice whose steer may have arrived", async () => {
    const lost = client(() => {
      throw new NativeTimeout("response");
    });
    expect(await sendNotice(lost.rpc, "turn-1", message)).toEqual({
      detail: "transport-unavailable",
      outcome: "ambiguous",
    });
    const other = client(() => ({ turnId: "turn-2" }));
    expect(await sendNotice(other.rpc, "turn-1", message)).toEqual({
      detail: "binding-mismatch",
      outcome: "ambiguous",
    });
    expect([...lost.calls, ...other.calls].map(({ method }) => method)).toEqual([
      "turn/steer",
      "turn/steer",
    ]);
  });
});

describe("recipientInput", () => {
  const { recipient } = message;
  const idle = { type: "idle" };
  const active = { activeFlags: [], type: "active" };
  const root = { canAcceptDirectInput: true, id: recipient, parentThreadId: null, source: "cli" };

  /**
   * The input state of a thread read as `thread` whose turns, newest first, have `turns` statuses.
   */
  function input(thread: object, turns: readonly string[] = []) {
    const rpc: RpcClient = {
      call: (method) =>
        Promise.resolve(
          method === "thread/read"
            ? { thread }
            : { data: turns.map((status, n) => ({ id: `turn-${n}`, status })) },
        ),
      close() {},
    };
    return recipientInput(rpc, recipient);
  }

  it.each([
    ["accepts an idle thread with no turn yet", idle, [], { held: false, turn: null }],
    [
      "accepts an idle thread whose latest turn is completed",
      idle,
      ["completed"],
      { held: false, turn: null },
    ],
    [
      "accepts an idle thread whose latest turn is interrupted",
      idle,
      ["interrupted"],
      { held: true, turn: null },
    ],
    [
      "accepts an idle thread whose latest turn is failed",
      idle,
      ["failed"],
      { held: false, turn: null },
    ],
    [
      "accepts a thread that a failed turn left in an error",
      { type: "systemError" },
      ["failed"],
      { held: false, turn: null },
    ],
    [
      "accepts an active thread whose latest turn runs",
      active,
      ["inProgress"],
      { held: false, turn: "turn-0" },
    ],
    ["refuses an active thread with no turn", active, [], { refusal: "state-unavailable" }],
    [
      "refuses an active thread whose latest turn ended",
      active,
      ["completed"],
      { refusal: "state-unavailable" },
    ],
    [
      "refuses an idle thread whose latest turn still reads as in progress",
      idle,
      ["inProgress"],
      { refusal: "state-unavailable" },
    ],
    [
      "refuses a thread that waits on a native question or approval",
      { activeFlags: ["waitingOnUserInput"], type: "active" },
      ["inProgress"],
      { refusal: "state-unavailable" },
    ],
  ] as const)("%s", async (_name, status, turns, expected) => {
    expect(await input({ ...root, status }, turns)).toEqual(expected);
  });

  it.each([
    ["without the direct-input flag", { canAcceptDirectInput: undefined }],
    ["that is not a root thread", { parentThreadId: "00000000-0000-4000-8000-000000000002" }],
    ["of an unknown source", { source: "subagent" }],
    ["with another ID", { id: "00000000-0000-4000-8000-000000000002" }],
  ])("refuses input to an idle thread %s", async (_name, change) => {
    expect(await input({ ...root, status: idle, ...change })).toEqual({
      refusal: "input-unavailable",
    });
  });
});
