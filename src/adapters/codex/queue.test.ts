import { describe, expect, it } from "vitest";

import { queueAdd } from "./queue.ts";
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

describe("queueAdd", () => {
  it("queues the text once and accepts only the exact echo of the request", async () => {
    const accepted = client(echo);
    expect(await queueAdd(accepted.rpc, message)).toEqual({ detail: null, outcome: "accepted" });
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
    expect(await queueAdd(other.rpc, message)).toEqual({
      detail: "binding-mismatch",
      outcome: "ambiguous",
    });
  });

  it("reports a native refusal as failed and an unclear outcome as ambiguous", async () => {
    const refused = client(() => {
      throw new RpcError({ code: -32601, message: "unknown method" }, "thread/queue/add");
    });
    expect(await queueAdd(refused.rpc, message)).toEqual({
      detail: "rpc-refusal",
      outcome: "failed",
    });
    for (const error of [new NativeTimeout("response"), new Error("socket closed")]) {
      const unclear = client(() => {
        throw error;
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await queueAdd(unclear.rpc, message)).toEqual({
        detail: "transport-unavailable",
        outcome: "ambiguous",
      });
      expect(unclear.calls).toHaveLength(1);
    }
  });
});
