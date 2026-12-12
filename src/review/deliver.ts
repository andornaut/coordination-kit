// `review deliver`: one typed result per (game, slot) for delivery-kit's runner. The brief is one
// stored message per (game, slot); natives only wake. The result is recorded, so a repeated call
// for the slot returns the recorded result without composing the brief again.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { type CliIdentity, cliMember, type ReviewResult } from "../core/cli/outcome.ts";
import type { GameLayout, Layout } from "../core/configuration/layout.ts";
import { holdLock, LockBusy, type LockHandle } from "../core/files/lock.ts";
import type { StoreContext } from "../store/db.ts";
import { checkDeliveryAccess, type DeliveryAccess } from "../store/deliveryAuthority.ts";
import type { WakePorts } from "../store/messages/wake.ts";
import {
  legacyReviewResultsDir,
  readReviewResult,
  reviewResultsDir,
  writeReviewResult,
} from "./resultReceipt.ts";
import { storeReview } from "./storeBrief.ts";
import type { NativeCollect } from "./storeNative.ts";

/** The store clock, and the environment and wake ports for the brief's wakes. */
export interface ReviewOptions extends StoreContext, DeliveryAccess {
  readonly wakePorts?: WakePorts;
  /** Test hook: replaces the native connection and collectors. */
  readonly collect?: NativeCollect;
}

const CALL_BUSY: ReviewResult = {
  detail: "another review deliver for this game holds its lock",
  reason: "recipient-busy",
  status: "deferred",
};

/**
 * Deliver the scheduled review for `slot` (epoch seconds) once. A recorded result for the slot is
 * returned as recorded; otherwise the brief is stored and its result recorded, except for lock
 * contention. Undefined when `signal` stopped the call before it began: nothing is recorded.
 */
export async function deliverReview(
  options: ReviewOptions,
  layout: Layout,
  game: GameLayout,
  slot: number,
  signal?: AbortSignal,
): Promise<ReviewResult | undefined> {
  checkDeliveryAccess(options, layout, true);
  // Shared workspaces keep the lock older CLI callers use. Standalone has no bus.
  const directory =
    layout.mode === "standalone"
      ? reviewResultsDir(layout, game, options)
      : legacyReviewResultsDir(game);
  mkdirSync(directory, { recursive: true });
  let lock: LockHandle;
  try {
    lock = holdLock(join(directory, "deliver.lock"), { nonBlocking: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      return CALL_BUSY;
    }
    throw error;
  }
  try {
    const previous = readReviewResult(options, layout, game, slot);
    if (previous !== undefined) {
      return previous;
    }
    if (signal?.aborted === true) {
      return undefined;
    }
    const stored = await storeReview(
      {
        clock: options.clock,
        env: options.env,
        layout,
        ...(options.admission === undefined ? {} : { admission: options.admission }),
        ...(options.wakePorts === undefined ? {} : { ports: options.wakePorts }),
        ...(options.collect === undefined ? {} : { collect: options.collect }),
      },
      game,
      slot,
    );
    writeReviewResult(options, layout, game, slot, stored);
    return stored;
  } finally {
    lock.release();
  }
}

/** The one stdout line of `review deliver`, in its documented key order. */
export function reviewDeliverLine(
  cli: CliIdentity,
  id: string,
  slot: string,
  result: ReviewResult,
): string {
  return `${JSON.stringify(
    Object.fromEntries([
      ["schema", 1],
      ["kind", "review-deliver"],
      ["appId", id],
      ["slot", slot],
      ["status", result.status],
      ["reason", result.reason],
      ["detail", result.detail],
      ["cli", cliMember(cli)],
    ]),
  )}\n`;
}
