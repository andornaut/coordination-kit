// The store's upgrade marker. The first write of Coordination Kit 20 to a store records it once,
// before that write's own events, so every earlier event and every landing before its time
// predates Coordination Kit 20 on the store. It also records the root app, which owns proposals
// recorded without an app.
import { WATCHDOG } from "../core/address.ts";
import type { Store } from "./db.ts";
import type { Actor, JsonObject, StoredEvent } from "./types.ts";

export const UPGRADE_KIND = "store.upgraded";
export const UPGRADE_KEY = "store.upgraded:20";
export const UPGRADE_ACTOR: Actor = Object.freeze({ nativeId: null, role: WATCHDOG });

/** The marker's payload: the app at the root (`"."`), or null when no single app is there. */
export function upgradePayload(rootApp: string | null): JsonObject {
  return { app: rootApp };
}

type Journal = Pick<Store, "eventByKey" | "head">;

/**
 * Whether a landing or close at `at` predates Coordination Kit 20 on this store. A store that holds
 * events but no marker has not been written by Coordination Kit 20, so all of it does. A store
 * Coordination Kit 20 created (its marker is the first event), and an empty store, have no such
 * history.
 */
export function predatesUpgrade(store: Journal, at: string): boolean {
  return upgradeHistory(store)(at);
}

/** `predatesUpgrade` for this store, read now so it outlives the store. */
export function upgradeHistory(store: Journal): (at: string) => boolean {
  const marker = store.eventByKey(UPGRADE_KEY);
  if (marker === undefined) {
    const history = store.head().seq > 0;
    return () => history;
  }
  const cutoff = marker.seq > 1 ? Date.parse(marker.at) : Number.NEGATIVE_INFINITY;
  return (at) => Date.parse(at) < cutoff;
}

/**
 * The app a proposal recorded before Coordination Kit 20, which has no `app`, belongs to: the root
 * app the marker recorded, read under current names, or the current root app while the store has
 * no marker. Before Coordination Kit 20 only a standalone project, the app at the root, proposed
 * items in its store.
 */
export function legacyProposalApp(
  store: Pick<Store, "eventByKey">,
  rootApp: string | null,
): string | null {
  const marker: StoredEvent | undefined = store.eventByKey(UPGRADE_KEY);
  if (marker === undefined) {
    return rootApp;
  }
  return typeof marker.payload.app === "string" ? marker.payload.app : null;
}
