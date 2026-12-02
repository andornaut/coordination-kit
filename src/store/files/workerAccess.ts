import type { Layout } from "../../core/configuration/layout.ts";
import { Store, type StoreContext } from "../db.ts";
import type { VerifiedWorkerCaller } from "../sessions/identity.ts";

/**
 * A worker proof port for file authority: `prove` supplies the verified lineage, and `allowed`
 * limits the verbs the child may run against the current store.
 */
export function fileWorkerCaller(
  context: StoreContext,
  layout: Layout,
  allowed: (store: Store, nativeId: string) => boolean,
  prove: (nativeId: string) => VerifiedWorkerCaller | null,
) {
  return (nativeId: string) => {
    const store = Store.readLayout(context, layout);
    try {
      return store?.fileBacked === true && allowed(store, nativeId) ? prove(nativeId) : null;
    } finally {
      store?.close();
    }
  };
}
