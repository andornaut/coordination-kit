import { join } from "node:path";

import { AddressError, type AppRoles, resolveSingleRole } from "../core/address.ts";
import { currentName } from "../core/configuration/config.ts";
import { type FrontMatterValue, readWorkFiles } from "./files.ts";

/** An app as owner resolution reads it. */
export interface OwnerApp extends AppRoles {
  readonly id: string;
  /** The configuration's former app IDs and role keys with their current names. */
  readonly renamed?: Readonly<Record<string, string>>;
  /** The renames the store's journal records, read only when a name does not resolve. */
  readonly renames?: () => { readonly role: (name: string) => string } | undefined;
}

/**
 * The role key an owner address names within its app: `APP/ROLE`, or `APP` of a single-role app,
 * resolved with `resolveSingleRole`. A former app ID or role key reads as its current name. Null
 * when the address is malformed or names no role of this app.
 */
export function ownerAddress(app: OwnerApp, value: string): string | null {
  const resolved = (name: string) => {
    try {
      return resolveSingleRole({ [app.id]: app }, name);
    } catch (error) {
      if (error instanceof AddressError) {
        return null;
      }
      throw error;
    }
  };
  const name = currentName(app, value);
  const found = resolved(name);
  if (found !== null) {
    return found;
  }
  const renamed = app.renames?.()?.role(name) ?? name;
  return renamed === name ? null : resolved(renamed);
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

/** A work file whose `owner` a rename changes, with its new text. */
export interface OwnerEdit {
  /** Absolute path of the work file. */
  readonly path: string;
  readonly from: string;
  readonly to: string;
  readonly text: string;
}

/**
 * The work files under `root` whose `owner` names a renamed app or role, each with its owner line
 * rewritten under `rename`. Other lines stay byte for byte.
 */
export function renamedOwners(root: string, rename: (key: string) => string): OwnerEdit[] {
  return readWorkFiles(root).flatMap(({ frontMatter, path, text }) => {
    const owner = frontMatter?.fields.owner;
    if (typeof owner !== "string" || rename(owner) === owner) {
      return [];
    }
    const lines = text.split("\n");
    const end = lines.indexOf("---", 1);
    const at = lines.findIndex((line, index) => index < end && /^owner:/u.test(line));
    if (at < 0) {
      return [];
    }
    lines[at] = `owner: ${rename(owner)}`;
    return [{ from: owner, path: join(root, path), text: lines.join("\n"), to: rename(owner) }];
  });
}
