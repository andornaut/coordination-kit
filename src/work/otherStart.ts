// Starts of work items by other people, told apart by the Git author of each start.
import type { Store } from "../store/db.ts";
import type { WorkRef } from "../store/types.ts";
import { type Author, authorText, samePerson } from "../store/work-records/author.ts";
import { readWorkRecord, startAuthor, startKey } from "../store/work-records/work.ts";
import type { Item } from "./journal.ts";

/** What `work take` warns of; the item is taken all the same. */
export interface TakeWarning {
  readonly code: "work-published-unchecked" | "work-started-elsewhere";
  readonly message: string;
  /** The start by another person; its author is null when it has none. */
  readonly start?: { readonly at: string; readonly author: Author | null; readonly role: string };
}

export const UNCHECKED: TakeWarning = {
  code: "work-published-unchecked",
  message: "could not check the published work, so someone else may have started this item",
};

/**
 * The warning for a start of `ref` by someone other than `me`: the start in the `published` item,
 * else the one in the store. When the authors cannot be compared, only a start that another clone
 * recorded counts. Call it before the take is recorded.
 */
export function startWarning(
  store: Store,
  ref: WorkRef,
  published: Item | undefined,
  me: Author | undefined,
): TakeWarning | null {
  const local = store.event(startKey(ref));
  const start =
    published?.entries.find(({ kind }) => kind === "work.started") ??
    (local && { at: local.at, author: startAuthor(local), crew: local.actor.address });
  if (start === undefined) {
    return null;
  }
  const { at, author } = start;
  const same = samePerson(author, me);
  if (same === true || (same === undefined && startedHere(store, ref, at))) {
    return null;
  }
  const role = start.crew!;
  const by = author === undefined ? `${role} in another clone` : authorText(author, [me]);
  return {
    code: "work-started-elsewhere",
    message: `started by ${by} at ${at}`,
    start: { at, author: author ?? null, role },
  };
}

/**
 * Whether this clone recorded the start made at `at`. It takes an item as it starts it, and an
 * imported start names no conversation.
 */
function startedHere(store: Store, ref: WorkRef, at: string): boolean {
  const local = store.event(startKey(ref));
  const record = readWorkRecord(store, ref);
  return (
    local?.at === at &&
    (local.actor.conversation !== null ||
      record?.assignee != null ||
      (record?.previous.length ?? 0) > 0)
  );
}

/** The person who started an item, as text shows them, or null unless that is someone else. */
export function otherStarter(
  author: Author | null,
  me: Author | undefined,
  others: readonly (Author | null)[] = [],
): string | null {
  return author !== null && samePerson(author, me) === false
    ? authorText(author, [me, ...others.map((other) => other ?? undefined)])
    : null;
}
