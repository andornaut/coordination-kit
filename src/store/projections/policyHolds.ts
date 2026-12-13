// Replay user-approved policy holds with their original issuer.
import { payloadText as text } from "../eventCodec.ts";
import { isRecordedOperator } from "../sessions/identity.ts";
import { ensure, type Projection, ROLE, type StoredEvent } from "../types.ts";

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

export const POLICY_HOLDS_PROJECTION: Projection = {
  apply: {
    "hold.policy-released": (index, event) => {
      const id = text(event.payload, "id");
      ensure(hasRecordedPolicyIssuer(event), "policy-issuer-unverified");
      const previous = index.get("policy_holds", [id]);
      if (previous !== undefined) {
        index.put("policy_holds", [id], {
          ...previous,
          release_approval: text(event.payload, "approval"),
          released_at: event.at,
          state: "released",
        });
      }
    },
    "hold.policy-set": (index, event) => {
      const p = event.payload;
      const id = text(p, "id");
      ensure(hasRecordedPolicyIssuer(event), "policy-issuer-unverified");
      ensure(index.get("policy_holds", [id]) === undefined, "duplicate-policy-hold");
      index.put("policy_holds", [id], {
        approval: text(p, "approval"),
        id,
        issuer: event.actor.role,
        reason: text(p, "reason"),
        release_approval: null,
        released_at: null,
        scope: text(p, "scope"),
        set_at: event.at,
        set_seq: event.seq,
        state: "active",
      });
    },
  },
  tables: ["policy_holds"],
};
