import { AddressError, type AppRoles, resolveSingleRole } from "../core/address.ts";
import { currentName } from "../core/configuration/config.ts";
import type { FrontMatterValue } from "./files.ts";

/** An app as owner resolution reads it. */
export interface OwnerApp extends AppRoles {
  readonly id: string;
  /** The configuration's former app IDs and role keys with their current names. */
  readonly renamed?: Readonly<Record<string, string>>;
}

/**
 * The role key an owner address names within its app: `APP/ROLE`, or `APP` of a single-role app,
 * resolved with `resolveSingleRole`. A former app ID or role key reads as its current name. Null
 * when the address is malformed or names no role of this app.
 */
export function ownerAddress(app: OwnerApp, value: string): string | null {
  try {
    return resolveSingleRole({ [app.id]: app }, currentName(app, value));
  } catch (error) {
    if (error instanceof AddressError) {
      return null;
    }
    throw error;
  }
}

/**
 * Resolve the work-file owner to a role of its app: an explicit `owner` address (null unless it
 * names one role), the app's only role, then the role named by `design`; else null.
 */
export function workOwner(
  app: OwnerApp,
  fields: Readonly<Record<string, FrontMatterValue>>,
): string | null {
  // A present owner is explicit: one that names no role of the app resolves to none.
  if (Object.hasOwn(fields, "owner")) {
    const owner = fields.owner;
    return typeof owner === "string" ? ownerAddress(app, owner) : null;
  }
  if (app.roles.length === 1) {
    return app.roles[0]!;
  }
  const design = typeof fields.design === "string" ? fields.design : "";
  const byDesign = `${app.id}/${design}`;
  return app.roles.includes(byDesign) ? byDesign : null;
}
