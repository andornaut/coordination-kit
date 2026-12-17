// Replay historical user policy holds as ordinary holds. Nothing writes these events any more.
import { payloadText as text } from "../eventCodec.ts";
import type { ProjectionIndex } from "../projectionIndex.ts";
import { isRecordedOperator } from "../sessions/identity.ts";
import { ensure, type JsonObject, ROLE, type StoredEvent } from "../types.ts";

export function hasRecordedPolicyIssuer(event: StoredEvent): boolean {
  const { actor, kind } = event;
  return (
    event.payload.issuer === actor.role &&
    (isRecordedOperator(actor) ||
      ((kind === "hold.policy-set" || kind === "hold.policy-released") &&
        actor.role !== null &&
        ROLE.test(actor.role) &&
        actor.nativeId === null &&
        actor.worker === undefined))
  );
}

/**
 * The ordinary hold a policy hold replays as. `role:<role>` holds that role, owned by it;
 * `app:<id>` and `work:<repository>:<id>` are owned by the issuer.
 */
export function policyHoldAsHold(
  payload: JsonObject,
  issuer: string | null,
): { readonly role: string | null; readonly scope: string; readonly work: readonly JsonObject[] } {
  const scope = text(payload, "scope") ?? "";
  const [kind, value, id] = scope.split(":");
  if (kind === "role" && value !== undefined) {
    return { role: value, scope: "role", work: [] };
  }
  if (kind === "work" && value !== undefined && id !== undefined) {
    return { role: issuer, scope, work: [{ id, repository: value }] };
  }
  return { role: issuer, scope, work: [] };
}

export function policyHoldSet(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "id");
  ensure(hasRecordedPolicyIssuer(event), "policy-issuer-unverified");
  ensure(index.get("holds", [id]) === undefined, "duplicate-policy-hold");
  const { role, scope, work } = policyHoldAsHold(p, event.actor.role);
  index.put("holds", [id], {
    id,
    issuer: event.actor.role,
    ledger_state: null,
    reason: text(p, "reason"),
    released_at: null,
    role,
    scope,
    set_at: event.at,
    set_seq: event.seq,
    source: "user-policy",
    state: "active",
    work: JSON.stringify(work),
  });
}

export function policyHoldReleased(index: ProjectionIndex, event: StoredEvent): void {
  const id = text(event.payload, "id");
  ensure(hasRecordedPolicyIssuer(event), "policy-issuer-unverified");
  const previous = index.get("holds", [id]);
  if (previous !== undefined) {
    index.put("holds", [id], { ...previous, released_at: event.at, state: "released" });
  }
}
