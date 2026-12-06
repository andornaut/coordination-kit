import type { CodexQueueProof } from "../../adapters/codex/queue.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import type { StoredEvent } from "../types.ts";

/** A definitive native result in its own durable system completion. */
export function codexWakeProof(event: StoredEvent | undefined): CodexQueueProof | undefined {
  if (
    event?.kind !== "wake.completed" ||
    event.actor.role !== null ||
    event.actor.nativeId !== null ||
    event.actor.worker !== undefined
  ) {
    return undefined;
  }
  const { codexReceipt: receipt, outcome, wake } = event.payload;
  if (
    !isCanonicalUuid(wake) ||
    event.key !== `wake.completed:${wake}` ||
    !isRecord(receipt) ||
    !isCanonicalUuid(receipt.recipient) ||
    typeof receipt.receiptSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(receipt.receiptSha256) ||
    typeof receipt.textSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(receipt.textSha256)
  ) {
    return undefined;
  }
  const { receiptSha256, recipient, status, textSha256 } = receipt;
  const keys = Object.keys(receipt).length;
  if (
    status === "accepted" &&
    outcome === "accepted" &&
    keys === 5 &&
    typeof receipt.queueId === "string" &&
    receipt.queueId !== ""
  ) {
    return { queueId: receipt.queueId, receiptSha256, recipient, status, textSha256 };
  }
  if ((status === "rejected" || status === "unsupported") && outcome === "failed" && keys === 4) {
    return { receiptSha256, recipient, status, textSha256 };
  }
  return undefined;
}
