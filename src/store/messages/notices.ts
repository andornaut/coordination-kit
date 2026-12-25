// The IDs of the messages Coordination Kit generates. They derive from what the message is about,
// so a repeated call stores nothing new.
import { NAMESPACE_URL, uuid5 } from "../../core/ids.ts";

/**
 * A UUID derived from its parts, stable across processes and releases. The `coordination-store`
 * prefix is only a namespace, kept so historical IDs recompute.
 */
export function derivedId(...parts: readonly (string | number)[]): string {
  return uuid5(NAMESPACE_URL, `coordination-store:${parts.join(":")}`);
}
