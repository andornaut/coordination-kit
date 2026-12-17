// Addresses as the store verbs take them: `APP` (every role of the app) or `APP/ROLE` (one role)
// where a command selects roles, the one role a value names, and the one recipient of
// `msg send --to`, resolved against the configured apps and the registry.
import {
  AddressError,
  resolveRecipient,
  resolveSingleRole,
  resolveTargetList,
} from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import type { Registry } from "../registry/schema.ts";
import { ReasonedStoreError, StoreError } from "./types.ts";

/**
 * Refuse an unknown app or role with `code` and an ambiguous `APP` with `role-ambiguous`; rethrow
 * a malformed address as a usage error.
 */
export function refusing<T>(code: string, resolve: () => T): T {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof AddressError && error.kind === "unknown") {
      throw new StoreError(code);
    }
    if (error instanceof AddressError && error.kind === "ambiguous") {
      throw new ReasonedStoreError("role-ambiguous", error.message);
    }
    throw error;
  }
}

/** The distinct configured role keys `values` target; an unknown app or role is `code`. */
export function addressedRoles(
  layout: Pick<Layout, "config">,
  values: readonly string[],
  code: string,
): string[] {
  return refusing(code, () => resolveTargetList(layout.config.apps, values));
}

/** `role` when the registry holds it, else the `code` refusal. */
function registered(registry: Registry, code: string, role: string): string {
  if (!Object.hasOwn(registry.roles, role)) {
    throw new StoreError(code);
  }
  return role;
}

/**
 * The one registered role key `value` names: `APP/ROLE`, or `APP` of a single-role app. Anything
 * else, including `APP` of an app with several roles, is refused with `code`.
 */
export function registeredRole(
  layout: Pick<Layout, "config">,
  registry: Registry,
  value: string,
  code: string,
): string {
  return registered(
    registry,
    code,
    refusing(code, () => resolveSingleRole(layout.config.apps, value)),
  );
}

/** The one registered recipient `value` names; see `resolveRecipient`. */
export function registeredRecipient(
  layout: Pick<Layout, "config">,
  registry: Registry,
  value: string,
  code: string,
  options: { readonly defaultRole?: boolean } = {},
): string {
  return registered(
    registry,
    code,
    refusing(code, () => resolveRecipient(layout.config.apps, value, options)),
  );
}
