// A standing closed-history policy: the user's approval for recurring closed-history compaction.
// The projection and every run fold the same events with the same rules.
import { REF } from "../../eventCodec.ts";
import { hasRecordedPolicyIssuer } from "../../projections/policyHolds.ts";
import { ensure, type JsonObject, ROLE, type StoredEvent, StoreError } from "../../types.ts";
import type { ClosedHistoryCohortRule } from "./closedHistory.ts";
import { HISTORY_WINDOW } from "./plan.ts";

export const POLICY_SET = "compaction.policy-set";
export const POLICY_REVOKED = "compaction.policy-revoked";
/** The persisted fallback for zero-floor policies, independent of future planner floors. */
export const ZERO_FLOOR_REPLAY_WINDOW = 100;

const POLICY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APP = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DAY_MS = 86_400_000;
const MAX_AGE_DAYS = 36_500;

export type ClosedHistoryPolicyScope =
  | { readonly kind: "all" }
  | { readonly kind: "role"; readonly role: string }
  | { readonly kind: "app"; readonly app: string };

export interface ClosedHistoryPolicyTerms {
  readonly approval: string;
  readonly minAgeDays: number;
  readonly scope: string;
  readonly window: number;
}

/** Flat projection row. `seq` and `hash` name the latest `compaction.policy-set` event. */
export interface ClosedHistoryPolicy extends ClosedHistoryPolicyTerms {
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

/** What a run's evidence and receipt cite: the exact revision of an active policy. */
export interface ClosedHistoryPolicyBinding {
  readonly hash: string;
  readonly id: string;
  readonly revision: number;
  readonly seq: number;
}

export function closedHistoryPolicyScope(scope: string): ClosedHistoryPolicyScope {
  if (scope === "all") {
    return { kind: "all" };
  }
  const [kind, value, ...rest] = scope.split(":");
  if (value !== undefined && rest.length === 0) {
    if (kind === "role" && ROLE.test(value)) {
      return { kind, role: value };
    }
    if (kind === "app" && APP.test(value)) {
      return { app: value, kind };
    }
  }
  throw new StoreError("compaction-policy-scope-invalid");
}

export function requirePolicyId(id: string): void {
  ensure(POLICY_ID.test(id), "compaction-policy-id-invalid");
}

export function requirePolicyApproval(approval: unknown): asserts approval is string {
  ensure(typeof approval === "string" && REF.test(approval), "compaction-policy-approval-invalid");
}

export function checkRetentionTerms(window: unknown, minAgeDays: unknown) {
  ensure(
    typeof window === "number" &&
      Number.isSafeInteger(window) &&
      (window === 0 || window >= HISTORY_WINDOW),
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
  return { minAgeDays, window };
}

export function checkPolicyTerms(terms: {
  readonly [K in keyof ClosedHistoryPolicyTerms]?: unknown;
}): ClosedHistoryPolicyTerms {
  const { approval, minAgeDays, scope, window } = terms;
  ensure(typeof scope === "string", "compaction-policy-scope-invalid");
  closedHistoryPolicyScope(scope);
  const retention = checkRetentionTerms(window, minAgeDays);
  requirePolicyApproval(approval);
  return { ...retention, approval, scope };
}

/** Apply one policy event. A revoked policy is final; a set while active amends it. */
export function nextClosedHistoryPolicy(
  previous: ClosedHistoryPolicy | undefined,
  event: StoredEvent,
): ClosedHistoryPolicy {
  ensure(hasRecordedPolicyIssuer(event), "policy-issuer-unverified");
  const payload: JsonObject = event.payload;
  const id = payload.id;
  ensure(typeof id === "string" && POLICY_ID.test(id), "compaction-policy-id-invalid");
  ensure(previous === undefined || previous.id === id, "compaction-policy-id-invalid");
  ensure(previous?.state !== "revoked", "compaction-policy-revoked");
  if (event.kind === POLICY_SET) {
    const revision = (previous?.revision ?? 0) + 1;
    ensure(payload.revision === revision, "compaction-policy-revision-invalid");
    const { window, zeroFloor } = payload;
    // Previous readers can replay a zero-floor revision with the ordinary positive window.
    ensure(
      zeroFloor === undefined
        ? window !== 0
        : zeroFloor === true && window === ZERO_FLOOR_REPLAY_WINDOW,
      "compaction-policy-window-invalid",
    );
    return {
      ...checkPolicyTerms({ ...payload, window: zeroFloor === true ? 0 : window }),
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
  requirePolicyApproval(payload.approval);
  return {
    ...previous,
    revokeApproval: payload.approval,
    revokedAt: event.at,
    revokedSeq: event.seq,
    state: "revoked",
  };
}

/** The policy as recorded through the given events. */
export function closedHistoryPolicyAt(
  events: readonly StoredEvent[],
  id: string,
): ClosedHistoryPolicy | undefined {
  let policy: ClosedHistoryPolicy | undefined;
  for (const event of events) {
    if ((event.kind === POLICY_SET || event.kind === POLICY_REVOKED) && event.payload.id === id) {
      policy = nextClosedHistoryPolicy(policy, event);
    }
  }
  return policy;
}

export function activeClosedHistoryPolicy(
  events: readonly StoredEvent[],
  id: string,
): ClosedHistoryPolicy {
  requirePolicyId(id);
  const policy = closedHistoryPolicyAt(events, id);
  ensure(policy !== undefined, "compaction-policy-missing");
  ensure(policy.state === "active", "compaction-policy-revoked");
  return policy;
}

export function closedHistoryPolicyBinding({
  hash,
  id,
  revision,
  seq,
}: ClosedHistoryPolicy): ClosedHistoryPolicyBinding {
  return { hash, id, revision, seq };
}

/** Refuse unless the bound revision is still the active policy through these events. */
export function boundClosedHistoryPolicy(
  events: readonly StoredEvent[],
  binding: ClosedHistoryPolicyBinding,
): ClosedHistoryPolicy {
  const policy = activeClosedHistoryPolicy(events, binding.id);
  ensure(
    policy.revision === binding.revision &&
      policy.seq === binding.seq &&
      policy.hash === binding.hash,
    "compaction-policy-changed",
  );
  return policy;
}

/**
 * Membership for a policy run: an original addressed to a covered role whose close, or the
 * original itself when it has none, is at least the minimum age before the reference time.
 * A zero-floor policy keeps timestamp validation without imposing an age cutoff.
 * `roles` is null when the scope covers every registered role.
 */
export function closedHistoryPolicyCohort(
  policy: Pick<ClosedHistoryPolicyTerms, "minAgeDays" | "window">,
  roles: ReadonlySet<string> | null,
  referenceAt: string,
): ClosedHistoryCohortRule {
  const reference = Date.parse(referenceAt);
  ensure(Number.isFinite(reference), "compaction-policy-reference-invalid");
  const cutoff = reference - policy.minAgeDays * DAY_MS;
  const zeroFloor = policy.window === 0 && policy.minAgeDays === 0;
  return (original, close) => {
    const to = original.payload.to;
    const at = Date.parse((close ?? original).at);
    const withinAge = !Number.isFinite(at) || (!zeroFloor && at > cutoff);
    return {
      member: typeof to === "string" && (roles === null || roles.has(to)) && !withinAge,
      withinAge,
    };
  };
}
