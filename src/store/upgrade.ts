// The upgrade marker Coordination Kit 20 recorded once in a store. Its payload `{app}` names the
// root app, which owns proposals recorded without an app.
import type { Store } from "./db.ts";
import type { StoredEvent } from "./types.ts";

export const UPGRADE_KEY = "store.upgraded:20";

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
