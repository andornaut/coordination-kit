// Record and revoke standing closed-history policies. The caller checks `store:maintain`.
import type { Store } from "../db.ts";
import { canonicalJson } from "../eventCodec.ts";
import {
  checkPolicyTerms,
  type ClosedHistoryPolicy,
  type ClosedHistoryPolicyTerms,
  POLICY_REVOKED,
  POLICY_SET,
  requirePolicyApproval,
  requirePolicyId,
  ZERO_FLOOR_REPLAY_WINDOW,
} from "../files/compaction/closedHistoryPolicy.ts";
import { COMPACTION_POLICIES_TABLE } from "../projections/compactionPolicies.ts";
import { type Actor, StoreError } from "../types.ts";

type Reader = Pick<Store, "index">;

interface PolicyResult {
  readonly duplicate: boolean;
  readonly policy: ClosedHistoryPolicy;
}

function policyRow(store: Reader, id: string): ClosedHistoryPolicy | undefined {
  return store.index.get(COMPACTION_POLICIES_TABLE, [id]) as ClosedHistoryPolicy | undefined;
}

function terms({ approval, minAgeDays, scope, window }: ClosedHistoryPolicyTerms) {
  return canonicalJson({ approval, minAgeDays, scope, window });
}

/** Record a policy, or amend an active one as a new revision. Identical terms are a no-op. */
export function setClosedHistoryPolicy(
  store: Store,
  actor: Actor,
  input: { readonly id: string } & ClosedHistoryPolicyTerms,
): PolicyResult {
  const { id } = input;
  requirePolicyId(id);
  const checked = checkPolicyTerms(input);
  return store.transaction(() => {
    const existing = policyRow(store, id);
    if (existing?.state === "revoked") {
      throw new StoreError("compaction-policy-revoked");
    }
    if (existing !== undefined && terms(existing) === terms(checked)) {
      return { duplicate: true, policy: existing };
    }
    const revision = (existing?.revision ?? 0) + 1;
    const recordedTerms =
      checked.window === 0
        ? { ...checked, window: ZERO_FLOOR_REPLAY_WINDOW, zeroFloor: true }
        : checked;
    store.append({
      actor,
      key: `${POLICY_SET}:${id}:${revision}`,
      kind: POLICY_SET,
      payload: { ...recordedTerms, id, issuer: actor.role, revision },
    });
    return { duplicate: false, policy: policyRow(store, id)! };
  });
}

/** Revoke a policy. Revocation is final; a repeat with the same approval is a no-op. */
export function revokeClosedHistoryPolicy(
  store: Store,
  actor: Actor,
  input: { readonly id: string; readonly approval: string },
): PolicyResult {
  const { approval, id } = input;
  requirePolicyId(id);
  requirePolicyApproval(approval);
  return store.transaction(() => {
    const existing = policyRow(store, id);
    if (existing === undefined) {
      throw new StoreError("compaction-policy-missing");
    }
    if (existing.state === "revoked") {
      if (existing.revokeApproval !== approval) {
        throw new StoreError("id-conflict");
      }
      return { duplicate: true, policy: existing };
    }
    store.append({
      actor,
      key: `${POLICY_REVOKED}:${id}`,
      kind: POLICY_REVOKED,
      payload: { approval, id, issuer: actor.role },
    });
    return { duplicate: false, policy: policyRow(store, id)! };
  });
}

/** Policies by ID. */
export function closedHistoryPolicies(store: Reader): readonly ClosedHistoryPolicy[] {
  return [
    ...(store.index.rows(COMPACTION_POLICIES_TABLE) as unknown as readonly ClosedHistoryPolicy[]),
  ].sort((left, right) => left.id.localeCompare(right.id));
}
