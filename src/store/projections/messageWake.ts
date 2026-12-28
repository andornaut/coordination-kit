// Each message's wake attempts. Blocker and reason text is validated before it is stored or
// printed, so nothing private reaches the output.
import { isRecord } from "../../core/validate.ts";
import type { ProjectionIndex } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import {
  ADDRESS,
  type JsonObject,
  type Projection,
  type StoredEvent,
  type WakeBlocker,
} from "../types.ts";

const CODE = /^[a-z][a-z0-9-]{0,95}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const BLOCKER_KINDS = ["question", "registry", "wake"];

export function safeWakeReason(input: unknown, fallback: string): string {
  return typeof input === "string" && CODE.test(input) && secretShape(input) === null
    ? input
    : fallback;
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value) && secretShape(value) === null;
}

export function safeWakeBlocker(value: unknown, owner: string): WakeBlocker | null {
  if (
    !isRecord(value) ||
    value.owner !== owner ||
    !ADDRESS.test(owner) ||
    typeof value.kind !== "string" ||
    !BLOCKER_KINDS.includes(value.kind) ||
    !safeId(value.id)
  ) {
    return null;
  }
  return { id: value.id, kind: value.kind as WakeBlocker["kind"], owner };
}

function exactMessages(index: ProjectionIndex, event: StoredEvent): void {
  const { address, messages, wake } = event.payload;
  if (!Array.isArray(messages) || typeof address !== "string" || typeof wake !== "string") {
    return;
  }
  for (const id of messages) {
    const row = typeof id === "string" ? index.get("messages", [id]) : undefined;
    // The one-off session that has an item reads its messages at an address of its own.
    if (typeof id !== "string" || (row?.to_address !== address && row?.item == null)) {
      continue;
    }
    const key = [id, wake];
    if (index.get("message_wakes", key) === undefined) {
      index.put("message_wakes", key, {
        coalesced: event.kind === "wake.coalesced" ? 1 : 0,
        message_id: id,
        seq: event.seq,
        wake_id: wake,
      });
    }
  }
}

export function blockerPayload(value: WakeBlocker | null): JsonObject | null {
  return value === null ? null : { ...value };
}

export const MESSAGE_WAKE_PROJECTION: Projection = {
  apply: {
    "wake.claimed": exactMessages,
    "wake.coalesced": exactMessages,
    "wake.refused": exactMessages,
  },
};
