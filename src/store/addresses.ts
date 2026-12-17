// Addresses as the store verbs take them: `APP`, `APP/ROLE` and, where a command selects several
// roles, `APP/*`, resolved against the configured apps and, for a write target, the registry.
import { AddressError, resolveAddresses } from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import type { Registry } from "../registry/schema.ts";
import { StoreError } from "./types.ts";

/**
 * The configured role keys `values` select; an unknown app or role is refused with `code`. A
 * malformed address is rethrown for the command layer to report as a usage error.
 */
export function addressedRoles(
  layout: Pick<Layout, "config">,
  values: readonly string[],
  code: string,
  options: { readonly all?: boolean } = {},
): string[] {
  try {
    return resolveAddresses(layout.config.apps, values, options);
  } catch (error) {
    if (error instanceof AddressError && error.kind === "unknown") {
      throw new StoreError(code);
    }
    throw error;
  }
}

/** The one registered role key `value` names; anything else is refused with `code`. */
export function registeredRole(
  layout: Pick<Layout, "config">,
  registry: Registry,
  value: string,
  code: string,
): string {
  const [role] = addressedRoles(layout, [value], code);
  if (role === undefined || !Object.hasOwn(registry.roles, role)) {
    throw new StoreError(code);
  }
  return role;
}
