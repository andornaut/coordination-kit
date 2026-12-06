import { join } from "node:path";

import { REASON_TOKENS, type ReasonToken, type ReviewResult } from "../core/cli/outcome.ts";
import type { GameLayout, Layout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { readJsonIfExists, writeJsonDurable } from "../core/files/durable.ts";
import { Store, type StoreContext } from "../store/db.ts";
import { derivedId } from "../store/messages/notices.ts";
import { DELIVERY_KIT_ACTOR } from "../store/sessions/identity.ts";

const STATUSES: ReadonlySet<string> = new Set(["delivered", "deferred", "skipped"]);
const SHA256 = /^[a-f0-9]{64}$/;

/** One receipt per slot and a lock shared by both receipt formats. */
export function reviewResultsDir(game: GameLayout): string {
  return join(game.busDir, "unblock", "review-deliver");
}

function recordPath(game: GameLayout, slot: number): string {
  return join(reviewResultsDir(game), `${slot}.json`);
}

export function reviewBriefKey(game: string, slot: number): string {
  return `review.brief:${game}:${slot}`;
}

function resultOf(value: unknown): ReviewResult | undefined {
  if (
    !isRecord(value) ||
    typeof value.status !== "string" ||
    !STATUSES.has(value.status) ||
    !(value.reason === null || (REASON_TOKENS as readonly unknown[]).includes(value.reason)) ||
    typeof value.detail !== "string"
  ) {
    return undefined;
  }
  return {
    detail: value.detail,
    reason: value.reason as ReasonToken | null,
    status: value.status as ReviewResult["status"],
  };
}

function verifiedBrief(
  context: Pick<StoreContext, "env">,
  layout: Layout,
  game: string,
  slot: number,
): { readonly hash: string; readonly result: ReviewResult } | undefined {
  const store = Store.readLayout(context, layout);
  try {
    const event = store?.eventByKey(reviewBriefKey(game, slot));
    if (
      event?.kind !== "review.brief" ||
      event.actor.role !== DELIVERY_KIT_ACTOR.role ||
      event.actor.nativeId !== null ||
      event.actor.worker !== undefined ||
      event.payload.game !== game ||
      event.payload.slot !== slot ||
      event.payload.messageId !== derivedId("review-brief", game, slot)
    ) {
      return undefined;
    }
    const result = resultOf(event.payload.result);
    return result?.status === "delivered" && result.reason === null
      ? { hash: event.hash, result }
      : undefined;
  } finally {
    store?.close();
  }
}

export function readReviewResult(
  context: Pick<StoreContext, "env">,
  layout: Layout,
  game: GameLayout,
  slot: number,
): ReviewResult | undefined {
  const path = recordPath(game, slot);
  const value = readJsonIfExists(path);
  if (value === undefined) {
    return undefined;
  }
  const invalid = () => new Error(`recorded review result is invalid: ${path}`);
  if (
    !isRecord(value) ||
    value.kind !== "review-deliver" ||
    value.game !== game.id ||
    value.slot !== slot
  ) {
    throw invalid();
  }
  if (value.schema === 2 && typeof value.briefHash === "string" && SHA256.test(value.briefHash)) {
    const brief = verifiedBrief(context, layout, game.id, slot);
    if (brief?.hash === value.briefHash) {
      return brief.result;
    }
    throw new Error(`recorded review result reference could not be verified: ${path}`);
  }
  const result = value.schema === 1 ? resultOf(value) : undefined;
  if (result === undefined) {
    throw invalid();
  }
  return result;
}

/** Called only after the review has finished its wake processing under the slot lock. */
export function writeReviewResult(
  context: Pick<StoreContext, "env">,
  layout: Layout,
  game: GameLayout,
  slot: number,
  result: ReviewResult,
): void {
  const path = recordPath(game, slot);
  const identity = { game: game.id, kind: "review-deliver", slot };
  if (
    context.env.COORDINATION_KIT_REVIEW_RESULT_REFERENCES === "1" &&
    result.status === "delivered"
  ) {
    const brief = verifiedBrief(context, layout, game.id, slot);
    if (brief?.result.detail === result.detail && brief.result.reason === result.reason) {
      writeJsonDurable(path, { ...identity, briefHash: brief.hash, schema: 2 });
      return;
    }
  }
  writeJsonDurable(path, { ...identity, ...result, schema: 1 });
}
