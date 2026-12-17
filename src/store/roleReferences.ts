import type { Store } from "./db.ts";
import type { Json, StoredEvent } from "./types.ts";

// Match structured role fields only. Free text, bodies and evidence paths are opaque.
const ROLE_FIELDS: Record<string, string[]> = {
  compaction_policies: ["issuer"],
  decisions: ["role", "by"],
  handoff_roles: ["role"],
  holds: ["role"],
  messages: ["from_role", "to_role"],
  policy_holds: ["issuer"],
  questions: ["role"],
  requests: ["owner", "required_owner"],
  review_briefs: ["recipient"],
  review_retention_routes: ["owner"],
  sessions: ["role"],
  wake_failures: ["role"],
  wake_state: ["role"],
  wakes: ["role"],
  work: ["owner"],
  work_evidence: ["actor"],
  work_retained: ["owner"],
};

const ROLE_KEYS = new Set([
  "actor",
  "blockOwner",
  "by",
  "issuer",
  "owner",
  "ownerRole",
  "parentRole",
  "recipient",
  "requiredOwner",
  "role",
  "sender",
]);

// Review snapshots contain nested arrays (wake plans, decisions, handoffs and retention).
// Count each event once even if several structured fields name the same role.
function mentionsRole(role: string, value: Json, key = ""): boolean {
  if (typeof value === "string") {
    return (ROLE_KEYS.has(key) && value === role) || (key === "scope" && value === `role:${role}`);
  }
  if (Array.isArray(value)) {
    const field = key === "roles" || key === "claudeRoles" ? "role" : key;
    return value.some((item: Json) => mentionsRole(role, item, field));
  }
  return (
    value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([field, child]) =>
        (key === "unread" && (field === "from" || field === "to") && child === role) ||
        mentionsRole(role, child, field),
    )
  );
}

export function refersToRole(role: string, { kind, payload }: StoredEvent) {
  return (
    mentionsRole(role, payload) ||
    (kind.startsWith("msg.") && (payload.from === role || payload.to === role))
  );
}

export function roleReferences(store: Store, role: string) {
  const counts: Record<string, number> = {};
  for (const [table, fields] of Object.entries(ROLE_FIELDS)) {
    const rows = store.index.rows(table);
    for (const field of fields) {
      const count = rows.filter((row) => row[field] === role).length;
      if (count) {
        counts[`${table}.${field}`] = count;
      }
    }
  }
  const events = store.events();
  const actors = events.filter((event) => event.actor.role === role).length;
  if (actors) {
    counts["events.actor"] = actors;
  }
  // A cleared block or reassigned retention owner may no longer occur in a projection.
  const mentions = events.filter((event) => refersToRole(role, event)).length;
  if (mentions) {
    counts["events.roleReferences"] = mentions;
  }
  return counts;
}
