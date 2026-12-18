import { existsSync } from "node:fs";

import type { Layout } from "../core/configuration/layout.ts";
import { JsonFileError } from "../core/files/durable.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { MEMORY, READ_ONLY_CLOCK, Store, type StoreContext } from "./db.ts";
import type { WakePorts } from "./messages/wake.ts";
import type { Renames } from "./renames.ts";
import { StoreError } from "./types.ts";

export interface StoreServiceContext extends StoreContext {
  readonly layout: Layout;
  readonly ports?: WakePorts;
}

export async function withStore<T>(
  context: StoreServiceContext,
  body: (store: Store) => T | Promise<T>,
  options: { readonly createMissing?: boolean } = {},
): Promise<T> {
  const store =
    options.createMissing === false
      ? (Store.readLayout(context, context.layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY))
      : Store.forLayout(context, context.layout);
  try {
    return await body(store);
  } finally {
    store.close();
  }
}

/**
 * The validated registry. Without a registry file it refuses `registry-missing`, an invalid one
 * `registry-invalid` and a role key the configuration no longer declares
 * `registry-role-unconfigured`, naming the key to rename; a file that cannot be read is the
 * transient `registry-unavailable`.
 */
export function registry(context: Pick<StoreServiceContext, "layout">): Registry {
  try {
    return readRegistry(context.layout);
  } catch (error) {
    if (error instanceof JsonFileError) {
      throw new StoreError("registry-unavailable");
    }
    throw error;
  }
}

/**
 * The renames the store's journal records, read once on first use. A store that cannot be read
 * records none.
 */
export function journalRenames(env: NodeJS.ProcessEnv, layout: Layout): () => Renames | undefined {
  let read = false;
  let renames: Renames | undefined;
  return () => {
    if (!read) {
      read = true;
      let store: Store | null = null;
      try {
        store = Store.readLayout({ env }, layout);
        renames = store?.renames();
      } catch {
        renames = undefined;
      } finally {
        store?.close();
      }
    }
    return renames;
  };
}

/** The registry, or undefined when none has been created yet. */
export function optionalRegistry(context: StoreServiceContext): Registry | undefined {
  return existsSync(context.layout.registryFile) ? registry(context) : undefined;
}
