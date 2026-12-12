import type { Layout } from "../core/configuration/layout.ts";
import { stateRoot } from "../core/configuration/stateRoot.ts";
import { resolveRole, UnknownRole } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import type { StoreGeneration } from "./context.ts";
import { Store, type StoreContext } from "./db.ts";
import { ensure } from "./types.ts";

/** Borrow a selected view for the duration of the caller's admission. */
export type DeliveryAdmission = Pick<
  StoreGeneration,
  "assertSnapshot" | "identity" | "layout" | "native" | "readRegistry" | "store" | "writable"
>;

export interface DeliveryAccess extends Pick<StoreContext, "env"> {
  readonly admission?: DeliveryAdmission;
}

export function checkDeliveryAccess(
  { admission }: DeliveryAccess,
  layout: Layout,
  write = false,
): void {
  if (admission !== undefined) {
    ensure(admission.layout === layout, "cutover-root");
    ensure(!write || admission.writable, "cutover-command-unsupported");
    admission.assertSnapshot();
  }
}

export function deliveryRegistry(context: DeliveryAccess, layout: Layout): Registry {
  checkDeliveryAccess(context, layout);
  return context.admission === undefined ? readRegistry(layout) : context.admission.readRegistry();
}

/** Pinned configuration may already name the stored address. */
export function deliveryRole(
  admission: DeliveryAdmission,
  registry: Registry,
  role: string,
): string {
  return resolveRole(
    registry,
    Object.hasOwn(registry.roles, role) ? role : admission.identity.storedRole(role),
  );
}

/** Keep unregistered configuration names available for the caller's normal validation. */
export function configuredDeliveryRole(admission: DeliveryAdmission, registry: Registry) {
  return (role: string): string => {
    try {
      return deliveryRole(admission, registry, role);
    } catch (error) {
      if (error instanceof UnknownRole) {
        return role;
      }
      throw error;
    }
  };
}

export function deliveryStateRoot(context: DeliveryAccess, layout: Layout): string {
  const worktrees =
    context.admission === undefined
      ? undefined
      : Object.values(deliveryRegistry(context, layout).roles).map(({ worktree }) => worktree);
  return stateRoot(layout, worktrees);
}

export function readDeliveryStore(context: DeliveryAccess, layout: Layout): Store | null {
  checkDeliveryAccess(context, layout);
  return context.admission === undefined
    ? Store.readLayout(context, layout)
    : context.admission.store;
}

export function writeDeliveryStore(context: DeliveryAccess & StoreContext, layout: Layout): Store {
  checkDeliveryAccess(context, layout, true);
  return context.admission === undefined
    ? Store.forLayout(context, layout)
    : context.admission.store;
}

export function closeDeliveryStore(context: DeliveryAccess, store: Store | null): void {
  if (context.admission === undefined) {
    store?.close();
  }
}
