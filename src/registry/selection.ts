// A role's effective harness changes when a session on another harness first binds it.
import {
  type Harness,
  LINEAGE_DEPTH,
  type Mutable,
  type RegistryDraft,
  type RoleRecord,
} from "./schema.ts";

/**
 * Record `chain`, the conversations the role's Claude binding was cleared from, oldest first,
 * keeping the newest LINEAGE_DEPTH. An empty chain removes the field.
 */
export function setClearedFrom(role: Mutable<RoleRecord>, chain: readonly string[]): void {
  setLineage(role, "clearedFrom", chain);
}

export function setCodexResetFrom(role: Mutable<RoleRecord>, chain: readonly string[]): void {
  setLineage(role, "codexResetFrom", chain);
}

function setLineage(
  role: Mutable<RoleRecord>,
  field: "clearedFrom" | "codexResetFrom",
  chain: readonly string[],
): void {
  const kept = chain.slice(-LINEAGE_DEPTH);
  if (kept.length === 0) {
    delete role[field];
  } else {
    role[field] = kept;
  }
}

/**
 * Make `harness` effective for each listed role, as an override only when it differs. A role whose
 * effective harness changes loses its /clear chain.
 */
export function applyHarness(
  draft: RegistryDraft,
  roles: readonly string[],
  harness: Harness,
): void {
  for (const key of roles) {
    const role = draft.roles[key];
    if (role === undefined) {
      continue;
    }
    if ((role.harness ?? draft.harness) !== harness) {
      setClearedFrom(role, []);
      setCodexResetFrom(role, []);
    }
    if (harness === draft.harness) {
      delete role.harness;
    } else {
      role.harness = harness;
    }
  }
}
