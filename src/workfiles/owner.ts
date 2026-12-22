import { join } from "node:path";

import { AddressError, type AppCrews, resolveSingleCrew } from "../core/address.ts";
import { type FrontMatterValue, readWorkFiles } from "./files.ts";

/** An app as owner resolution reads it. */
export interface OwnerApp extends AppCrews {
  readonly id: string;
  /** The renames the store's journal records, read only when a name does not resolve. */
  readonly renames?: () => { readonly crew: (name: string) => string } | undefined;
}

/**
 * The crew key an owner address names within its app: `APP/CREW`, or `APP` of a single-crew app,
 * resolved with `resolveSingleCrew`. A former app ID or crew key reads as its current name. Null
 * when the address is malformed or names no crew of this app.
 */
export function ownerAddress(app: OwnerApp, value: string): string | null {
  const resolved = (name: string) => {
    try {
      return resolveSingleCrew({ [app.id]: app }, name);
    } catch (error) {
      if (error instanceof AddressError) {
        return null;
      }
      throw error;
    }
  };
  const found = resolved(value);
  if (found !== null) {
    return found;
  }
  const renamed = app.renames?.()?.crew(value) ?? value;
  return renamed === value ? null : resolved(renamed);
}

/**
 * Resolve the work-file owner to a crew of its app: an explicit `crew` address (null unless it
 * names one crew), else the app's only crew; else null.
 */
export function workOwner(
  app: OwnerApp,
  fields: Readonly<Record<string, FrontMatterValue>>,
): string | null {
  // A present crew is explicit: one that names no crew of the app resolves to none.
  if (Object.hasOwn(fields, "crew")) {
    const crew = fields.crew;
    return typeof crew === "string" ? ownerAddress(app, crew) : null;
  }
  return app.crews.length === 1 ? app.crews[0]! : null;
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
 * The work files under `root` whose `crew` names a renamed app or crew, each with its crew line
 * rewritten under `crew rename`. Other lines stay byte for byte.
 */
export function renamedOwners(root: string, rename: (key: string) => string): OwnerEdit[] {
  return readWorkFiles(root).flatMap(({ frontMatter, path, text }) => {
    const owner = frontMatter?.fields.crew;
    if (typeof owner !== "string" || rename(owner) === owner) {
      return [];
    }
    const lines = text.split("\n");
    const end = lines.indexOf("---", 1);
    const at = lines.findIndex((line, index) => index < end && /^crew:/u.test(line));
    if (at < 0) {
      return [];
    }
    lines[at] = `crew: ${rename(owner)}`;
    return [{ from: owner, path: join(root, path), text: lines.join("\n"), to: rename(owner) }];
  });
}
