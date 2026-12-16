import type { Layout } from "../core/configuration/layout.ts";
import { resolveRole } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { MEMORY, READ_ONLY_CLOCK, Store, type StoreContext } from "./db.ts";
import type { WakePorts } from "./messages/wake.ts";
import type { openRoleContinuation } from "./roleCutover.ts";
import { ensure, StoreError, UNBOUND_MESSAGE_SENDER } from "./types.ts";

export type StoreGeneration = ReturnType<typeof openRoleContinuation>;

export interface StoreServiceContext extends StoreContext {
  readonly generation?: StoreGeneration;
  readonly layout: Layout;
  readonly ports?: WakePorts;
}

export async function withStore<T>(
  context: StoreServiceContext,
  body: (store: Store) => T | Promise<T>,
  options: { readonly createMissing?: boolean } = {},
): Promise<T> {
  // The dispatcher owns the snapshot and keeps it open through fenced output.
  if (context.generation) {
    const { layout, store } = context.generation;
    ensure(context.layout === layout, "cutover-root");
    ensure(
      context.generation.writable || options.createMissing === false,
      "cutover-command-unsupported",
    );
    context.generation.assertSnapshot();
    const result = await body(store);
    context.generation.assertSnapshot();
    return result;
  }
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

export function roleFilter<T extends { readonly role?: string }>(
  context: StoreServiceContext,
  filter: T,
): T {
  const { generation } = context;
  if (filter.role === undefined) {
    return filter;
  }
  if (generation) {
    return { ...filter, role: generation.identity.storedRole(filter.role) };
  }
  return filter;
}

export function roleAddress(context: StoreServiceContext, roles: Registry) {
  const identity = context.generation?.identity;
  return {
    publicName: (role: string) =>
      role === UNBOUND_MESSAGE_SENDER ? role : (identity?.publicName(role) ?? role),
    storedRole: (name: string) => identity?.storedRole(name) ?? resolveRole(roles, name),
  };
}

export function registry(context: StoreServiceContext): Registry {
  if (context.generation) {
    ensure(context.generation.layout === context.layout, "cutover-root");
    return context.generation.readRegistry();
  }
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
