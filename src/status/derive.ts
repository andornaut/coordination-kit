// One derived status per item, by documented precedence over front matter, store records,
// imported request state and delivery evidence. Pure; see docs/reference/commands.md#status.

import type { ShipmentPath } from "../workfiles/files.ts";

const DERIVED_STATUSES = [
  "requested",
  "proposed",
  "approved",
  "in-progress",
  "landed",
  "deployed",
  "done",
  "declined",
  "cancelled",
  "superseded",
] as const;
export type DerivedStatus = (typeof DERIVED_STATUSES)[number];

interface WorkFileEvidence {
  /** The front-matter `status` on `main`. */
  readonly frontMatter: string | null;
  /** The ID of an active work file on `main` whose `supersedes` names this item. */
  readonly supersededBy: string | null;
  readonly landed: boolean;
  readonly deployed: boolean;
  readonly shipment: ShipmentPath | null;
  readonly publishedSource: boolean;
  /** A store start or a linked imported request in an active state exists. */
  readonly started: boolean;
}

interface Derived {
  readonly status: DerivedStatus;
  readonly replacement: string | null;
  /** True with delivery evidence; false for `done` with a declared shipment and none; else null. */
  readonly deliveryVerified: boolean | null;
  /** The verified boundary, or no claim. */
  readonly deliveryEvidence: "deployed" | "source" | null;
}

function verification(
  evidence: WorkFileEvidence,
  status: DerivedStatus,
): Pick<Derived, "deliveryEvidence" | "deliveryVerified"> {
  if (evidence.publishedSource) {
    return { deliveryEvidence: "source", deliveryVerified: true };
  }
  if (evidence.deployed) {
    return { deliveryEvidence: "deployed", deliveryVerified: true };
  }
  return {
    deliveryEvidence: null,
    deliveryVerified: evidence.shipment !== null && status === "done" ? false : null,
  };
}

/**
 * Work-file items, first match wins: superseded, cancelled, declined, done (front matter `done`,
 * whatever the evidence), deployed, landed (a landing commit), in-progress (`approved` and
 * started), approved, then proposed for `proposed` or any unrecognized front-matter status.
 */
export function deriveWorkFile(evidence: WorkFileEvidence): Derived {
  const { frontMatter } = evidence;
  if (frontMatter === "superseded" || evidence.supersededBy !== null) {
    return {
      ...verification(evidence, "superseded"),
      replacement: evidence.supersededBy,
      status: "superseded",
    };
  }
  const status = ((): DerivedStatus => {
    if (frontMatter === "cancelled" || frontMatter === "declined" || frontMatter === "done") {
      return frontMatter;
    }
    if (evidence.deployed) {
      return "deployed";
    }
    if (evidence.landed) {
      return "landed";
    }
    if (frontMatter === "approved") {
      return evidence.started ? "in-progress" : "approved";
    }
    return "proposed";
  })();
  return { ...verification(evidence, status), replacement: null, status };
}

/** `--state` values: every derived status, and `unverified` for done items without evidence. */
export const STATE_FILTERS = [...DERIVED_STATUSES, "unverified"] as const;
export type StateFilter = (typeof STATE_FILTERS)[number];

/** Statuses after which an item needs nothing more. */
export const CLOSED: ReadonlySet<DerivedStatus> = new Set([
  "done",
  "declined",
  "cancelled",
  "superseded",
]);

/** Imported request states that count an approved item as started. */
export const ACTIVE_LEDGER_STATES: ReadonlySet<string> = new Set([
  "started",
  "blocked",
  "waiting",
  "ready",
  "checked",
  "integrated",
  "delivered",
]);
