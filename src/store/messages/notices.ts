// Messages Coordination Kit sends as its watchdog. IDs derive from what the message is about, so a
// repeated call stores nothing new.
import { NAMESPACE_URL, uuid5 } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { secretShape } from "../secrets.ts";
import type { Actor, MessageLink } from "../types.ts";
import { messageRow, sendMessage } from "./messages.ts";

/**
 * A UUID derived from its parts, stable across processes and releases. The `coordination-store`
 * prefix is only a namespace, kept so historical IDs recompute.
 */
export function derivedId(...parts: readonly (string | number)[]): string {
  return uuid5(NAMESPACE_URL, `coordination-store:${parts.join(":")}`);
}

export interface Notice {
  readonly id: string;
  readonly to: string;
  readonly body: string;
  /** The same body without its free-text detail, stored when the body is secret-shaped. */
  readonly fallback: string;
  readonly links?: readonly MessageLink[];
}

/**
 * Store one notice from `sender` unless its ID is already stored. Returns true when this
 * call stored it. Runs in the caller's transaction.
 */
export function storeNotice(store: Store, sender: Actor, notice: Notice): boolean {
  if (messageRow(store, notice.id) !== undefined) {
    return false;
  }
  const body = secretShape(notice.body) === null ? notice.body : notice.fallback;
  return !sendMessage(store, sender, {
    body,
    id: notice.id,
    links: notice.links ?? [],
    to: notice.to,
  }).duplicate;
}
