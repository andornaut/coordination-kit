// `crew retire` records each retirement as an `app.retired` event naming the app and its crew
// keys. History recorded under a retired app stays in the journal and reads as before; `work list`
// leaves out the records of an app the journal records as retired while it is not configured.
import type { Store } from "./db.ts";

/** The journal event kind of one retirement. */
export const RETIRE_KIND = "app.retired";

/**
 * The journal key of one retirement: the app and a UUID the retirement chose when it began, so the
 * same retirement records once and a later one of the same app records again.
 */
export function retireEventKey(app: string, id: string): string {
  return `${RETIRE_KIND}:${app}:${id}`;
}

/** The apps the journal records as retired, under their current names. */
export function retiredApps(store: Pick<Store, "events">): Set<string> {
  return new Set(
    store
      .events({ kinds: [RETIRE_KIND] })
      .flatMap(({ payload }) => (typeof payload.app === "string" ? [payload.app] : [])),
  );
}
