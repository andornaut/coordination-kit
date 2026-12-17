// A role's effective harness changes only when a handoff completes or is cancelled. Selection
// changes transport only, never activation or ownership evidence.
import type { Clock } from "../core/clock.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { resolveHarness } from "./resolve.ts";
import type { Harness, Registry, RegistryDraft } from "./schema.ts";
import { updateRegistry } from "./store.ts";

/** Make `harness` effective for each listed role, as an override only when it differs. */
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
    if (harness === draft.harness) {
      delete role.harness;
    } else {
      role.harness = harness;
    }
  }
}

/**
 * Select `harness` for each listed role not already on it, under the registry's revision-checked
 * write lock with `registry`'s revision. Returns `registry` itself, without a write, when every
 * listed role is already on `harness`. Other roles, the other harness's conversation IDs and all
 * activation and ownership fields are unchanged.
 */
export function switchHarness(
  clock: Clock,
  layout: Layout,
  registry: Registry,
  roles: readonly string[],
  harness: Harness,
): Registry {
  const moving = roles.filter(
    (role) => Object.hasOwn(registry.roles, role) && resolveHarness(registry, role) !== harness,
  );
  if (moving.length === 0) {
    return registry;
  }
  return updateRegistry(clock, layout, registry.revision, (draft) =>
    applyHarness(draft, moving, harness),
  );
}
