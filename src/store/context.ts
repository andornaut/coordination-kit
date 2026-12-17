import type { Layout } from "../core/configuration/layout.ts";
import { resolveRole } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { MEMORY, READ_ONLY_CLOCK, Store, type StoreContext } from "./db.ts";
import type { WakePorts } from "./messages/wake.ts";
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

/** Role names as the store records them and as commands print them, which are the same. */
export function roleAddress(_context: StoreServiceContext, roles: Registry) {
  return {
    publicName: (role: string) => role,
    storedRole: (name: string) => resolveRole(roles, name),
  };
}

export function registry(context: StoreServiceContext): Registry {
  try {
    return readRegistry(context.layout);
  } catch {
    throw new StoreError("registry-unavailable");
  }
}

export function optionalRegistry(context: StoreServiceContext): Registry | undefined {
  try {
    return registry(context);
  } catch (error) {
    if (error instanceof StoreError && error.code === "registry-unavailable") {
      return undefined;
    }
    throw error;
  }
}
