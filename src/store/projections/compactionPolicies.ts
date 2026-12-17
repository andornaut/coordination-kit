// Replay of historical standing closed-history compaction policies. Nothing writes these events
// any more; the projection keeps each policy with its original issuer and latest revision.
import { SLUG_PATTERN } from "../../core/address.ts";
import { REF } from "../eventCodec.ts";
import type { ProjectionIndex } from "../projectionIndex.ts";
import { ensure, type Projection, ROLE, type StoredEvent } from "../types.ts";
import { hasRecordedPolicyIssuer } from "./policyHolds.ts";

const POLICY_SET = "compaction.policy-set";
const POLICY_REVOKED = "compaction.policy-revoked";
/** The persisted fallback for zero-floor policies. */
const ZERO_FLOOR_REPLAY_WINDOW = 100;
/** The smallest positive window a policy could record. */
const MIN_WINDOW = 100;
const POLICY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_AGE_DAYS = 36_500;

export const COMPACTION_POLICIES_TABLE = "compaction_policies";

/** Flat projection row. `seq` and `hash` name the latest `compaction.policy-set` event. */
interface ClosedHistoryPolicy {
  readonly approval: string;
  readonly minAgeDays: number;
  readonly scope: string;
  readonly window: number;
  readonly id: string;
  readonly issuer: string | null;
  readonly revision: number;
  readonly seq: number;
  readonly hash: string;
  readonly setAt: string;
  readonly state: "active" | "revoked";
  readonly revokeApproval: string | null;
  readonly revokedAt: string | null;
  readonly revokedSeq: number | null;
}

function checkScope(scope: unknown): asserts scope is string {
  const [kind, value, ...rest] = typeof scope === "string" ? scope.split(":") : [];
  ensure(
    scope === "all" ||
      (value !== undefined &&
        rest.length === 0 &&
        ((kind === "role" && ROLE.test(value)) || (kind === "app" && SLUG_PATTERN.test(value)))),
    "compaction-policy-scope-invalid",
  );
}

function requireApproval(approval: unknown): asserts approval is string {
  ensure(typeof approval === "string" && REF.test(approval), "compaction-policy-approval-invalid");
}

function checkTerms({ approval, minAgeDays, scope, window }: Readonly<Record<string, unknown>>) {
  checkScope(scope);
  ensure(
    typeof window === "number" &&
      Number.isSafeInteger(window) &&
      (window === 0 || window >= MIN_WINDOW),
    "compaction-policy-window-invalid",
  );
  ensure(
    typeof minAgeDays === "number" &&
      Number.isSafeInteger(minAgeDays) &&
      minAgeDays >= 0 &&
      minAgeDays <= MAX_AGE_DAYS &&
      (window !== 0 || minAgeDays === 0),
    "compaction-policy-age-invalid",
  );
  requireApproval(approval);
  return { approval, minAgeDays, scope, window };
}

/** Apply one policy event. A revoked policy is final; a set while active amends it. */
function nextPolicy(
  previous: ClosedHistoryPolicy | undefined,
  event: StoredEvent,
): ClosedHistoryPolicy {
  ensure(hasRecordedPolicyIssuer(event), "policy-issuer-unverified");
  const { payload } = event;
  const id = payload.id;
  ensure(typeof id === "string" && POLICY_ID.test(id), "compaction-policy-id-invalid");
  ensure(previous === undefined || previous.id === id, "compaction-policy-id-invalid");
  ensure(previous?.state !== "revoked", "compaction-policy-revoked");
  if (event.kind === POLICY_SET) {
    const revision = (previous?.revision ?? 0) + 1;
    ensure(payload.revision === revision, "compaction-policy-revision-invalid");
    const { window, zeroFloor } = payload;
    ensure(
      zeroFloor === undefined
        ? window !== 0
        : zeroFloor === true && window === ZERO_FLOOR_REPLAY_WINDOW,
      "compaction-policy-window-invalid",
    );
    return {
      ...checkTerms({ ...payload, window: zeroFloor === true ? 0 : window }),
      hash: event.hash,
      id,
      issuer: event.actor.role,
      revision,
      revokeApproval: null,
      revokedAt: null,
      revokedSeq: null,
      seq: event.seq,
      setAt: event.at,
      state: "active",
    };
  }
  ensure(event.kind === POLICY_REVOKED, "compaction-policy-event-invalid");
  ensure(previous !== undefined, "compaction-policy-missing");
  requireApproval(payload.approval);
  return {
    ...previous,
    revokeApproval: payload.approval,
    revokedAt: event.at,
    revokedSeq: event.seq,
    state: "revoked",
  };
}

function apply(index: ProjectionIndex, event: StoredEvent): void {
  const key = [typeof event.payload.id === "string" ? event.payload.id : null];
  const previous = index.get(COMPACTION_POLICIES_TABLE, key) as ClosedHistoryPolicy | undefined;
  index.put(COMPACTION_POLICIES_TABLE, key, { ...nextPolicy(previous, event) });
}

export const COMPACTION_POLICIES_PROJECTION: Projection = {
  apply: { [POLICY_REVOKED]: apply, [POLICY_SET]: apply },
  tables: [COMPACTION_POLICIES_TABLE],
};
