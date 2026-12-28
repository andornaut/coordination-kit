// Portable item history. Only these fields cross the repository boundary. Local events keep
// their message identity, private references, ordering, and links to operational records.
import { roleOf } from "../core/address.ts";
import { sha256Hex } from "../core/ids.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { closeWorkStarts } from "../store/messages/messages.ts";
import { renamePayload, type Renames } from "../store/renames.ts";
import { ADDRESS, type JsonObject, ReasonedStoreError, StoreError } from "../store/types.ts";
import { type Author, isAuthor, recordedAuthor } from "../store/work-records/author.ts";
import { checkRef, FINISH_STATUSES, SHA } from "../store/work-records/work.ts";
import { ITEM_ID } from "./projects.ts";

export interface Entry {
  at: string;
  /** The Git author; absent when the clone that recorded the entry had none or was older. */
  author?: Author;
  kind: string;
  /** An address, under the name that published journals have. */
  crew: string | null;
  data: JsonObject;
}
export interface Item {
  schema: 1;
  repository: string;
  id: string;
  entries: Entry[];
}
export type Journal = Map<string, Item>;
/** The shared fields of each shared kind. */
const fields: Record<string, string[]> = {
  "work.blocked": ["blockOwner"],
  "work.finished": ["owner", "status", "successors", "sha"],
  "work.ready": [],
  "work.started": ["owner", "parent"],
  "work.unblocked": [],
};

/** Whether entries of `kind` cross the repository boundary. */
function isShared(kind: string): boolean {
  return Object.hasOwn(fields, kind);
}

/** An invalid journal item, naming the item and the rule it breaks. */
function invalid(id: string, rule: string): never {
  throw new ReasonedStoreError("work-journal-invalid", `${id}: ${rule}`);
}

function check(condition: unknown, id: string, rule: string): asserts condition {
  if (!condition) {
    invalid(id, rule);
  }
}

const digest = (value: unknown) => sha256Hex(canonicalJson(value));

function pick(input: JsonObject, names: string[]): JsonObject {
  return Object.fromEntries(
    names.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]),
  ) as JsonObject;
}

function portable(kind: string, payload: JsonObject): JsonObject {
  const data = pick(payload, fields[kind]!);
  return data.parent == null
    ? data
    : { ...data, parent: pick(data.parent as JsonObject, ["repository", "id"]) };
}

/** The project's items from the local store. */
export function localItems(store: Store, repository: string): Journal {
  const items: Journal = new Map();
  for (const event of store.events({ kinds: Object.keys(fields) })) {
    const { actor, at, kind, payload } = event;
    if (payload.repository !== repository) {
      continue;
    }
    const id = payload.id as string;
    const item = items.get(id) ?? { entries: [] as Entry[], id, repository, schema: 1 };
    const data = portable(kind, payload);
    const by = actor.address ?? (typeof payload.owner === "string" ? payload.owner : null);
    // The address of a one-off session means nothing to another clone.
    const crew = by === null ? null : roleOf(by);
    // An item started or finished under both a former and the current project ID keeps the first.
    // So does one recorded ready again: the summary and evidence that changed are not shared.
    if (
      kind !== "work.blocked" &&
      kind !== "work.unblocked" &&
      item.entries.some((entry) => entry.kind === kind)
    ) {
      continue;
    }
    const author = recordedAuthor(payload.author);
    item.entries.push({ at, ...(author === undefined ? {} : { author }), crew, data, kind });
    items.set(id, item);
  }
  return items;
}

/** Whether `ref` is a work reference `checkRef` accepts. */
function isRef(ref: { id: string; repository: string }): boolean {
  try {
    checkRef(ref);
    return true;
  } catch (error) {
    if (error instanceof StoreError) {
      return false;
    }
    throw error;
  }
}

/**
 * Validate a project's journal. An invalid item is `work-journal-invalid` with `ID: RULE` as its
 * reason, after `source:`, which names where the journal came from.
 */
export function validate(items: Journal, repository: string, source: string) {
  try {
    validateItems(items, repository);
  } catch (error) {
    if (error instanceof ReasonedStoreError && error.code === "work-journal-invalid") {
      throw new ReasonedStoreError(error.code, `${source}: ${error.reason}`);
    }
    throw error;
  }
}

/**
 * The items of `items` that are valid on their own under the current rules. A journal published
 * under earlier rules can hold items these rules refuse, such as one whose ID is not a work ID. Their
 * authors are read without secret-shaped fields, as the store holds them.
 */
export function validItems(items: Journal, repository: string): Journal {
  const valid: Journal = new Map();
  for (const [id, item] of items) {
    try {
      validateItems(new Map([[id, item]]), repository);
      valid.set(id, { ...item, entries: item.entries.map(withoutSecrets) });
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
    }
  }
  return valid;
}

function withoutSecrets(entry: Entry): Entry {
  const { author: recorded, ...rest } = entry;
  const author = recordedAuthor(recorded);
  return author === undefined ? rest : { ...rest, author };
}

function validateItems(items: Journal, repository: string) {
  const graph = new Map<string, string[]>();
  for (const [id, item] of items) {
    check(ITEM_ID.test(id) && item.id === id, id, "the file name and id differ");
    check(item.schema === 1 && item.repository === repository, id, `not an item of ${repository}`);
    check(Array.isArray(item.entries) && item.entries.length > 0, id, "no entries");
    check(isRef({ id, repository }), id, "the ID is not a work ID, such as ck-0001");
    let closed = false,
      started = false,
      blocked = false,
      ready = false;
    let deps: string[] = [];
    for (const entry of item.entries) {
      const { at, author, crew, data: p, kind } = entry;
      const rule = (text: string) => `${kind}: ${text}`;
      check(isShared(kind), id, rule("not a shared kind"));
      check(typeof crew === "string" && ADDRESS.test(crew), id, rule("crew is not an address"));
      check(new Date(at).toISOString() === at, id, rule("at is not a UTC timestamp"));
      check(author === undefined || isAuthor(author), id, rule("author is not a name and email"));
      check(!closed, id, rule("follows the close"));
      check(
        canonicalJson(entry) === canonicalJson({ at, author, crew, data: portable(kind, p), kind }),
        id,
        rule("has fields that are not shared"),
      );
      switch (kind) {
        case "work.started": {
          if (p.parent != null) {
            const parent = p.parent as unknown as { id: string; repository: string };
            check(isRef(parent), id, rule("parent is not a work reference"));
            if (parent.repository === repository) {
              deps = [parent.id];
            }
          }
          check(!started, id, rule("repeats the start"));
          started = true;
          break;
        }
        case "work.blocked":
          check(
            p.blockOwner == null || ADDRESS.test(p.blockOwner as string),
            id,
            rule("blockOwner is not an address"),
          );
          blocked = true;
          break;
        case "work.unblocked":
          check(blocked, id, rule("without a block"));
          blocked = false;
          break;
        case "work.ready":
          check(started && !ready && !blocked, id, rule("not started, blocked or repeated"));
          ready = true;
          break;
        case "work.finished":
          check(
            p.status === undefined || FINISH_STATUSES.includes(p.status as never),
            id,
            rule("status is not a finish status"),
          );
          check(
            p.sha === undefined ||
              (p.status === undefined && typeof p.sha === "string" && SHA.test(p.sha)),
            id,
            rule("sha is not the commit of a done finish"),
          );
          check(
            p.successors === undefined ||
              (Array.isArray(p.successors) && p.successors.every((s) => ITEM_ID.test(s as string))),
            id,
            rule("successors are not item IDs"),
          );
          closed = true;
          break;
      }
    }
    graph.set(id, deps);
  }
  const visiting = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) {
      throw new ReasonedStoreError("work-dependency-cycle", id);
    }
    if (!graph.has(id)) {
      return;
    }
    visiting.add(id);
    for (const dep of graph.get(id)!) {
      visit(dep);
    }
    visiting.delete(id);
    graph.delete(id);
  }
  for (const id of graph.keys()) {
    visit(id);
  }
}

/** A journal read from the branch, with its recorded names read under current ones. */
export function renameJournal(renames: Renames, items: Journal): Journal {
  const renamed: Journal = new Map();
  for (const [id, item] of items) {
    renamed.set(id, {
      ...item,
      entries: item.entries.map((entry) => ({
        ...entry,
        crew: entry.crew === null ? null : renames.address(entry.crew),
        data: renamePayload(renames, entry.kind, entry.data),
      })),
      repository: renames.project(item.repository),
    });
  }
  return renamed;
}

/** The store key of a shared entry: one per item for its start and close. */
export function entryKey({ id, repository }: Item, entry: Entry): string {
  const { kind } = entry;
  const base = `${kind}:${repository}:${id}`;
  return ["work.started", "work.finished"].includes(kind)
    ? base
    : `${base}:shared:${digest(entry)}`;
}

/** Import `entries` of `item` into the store; an entry the store already holds is a conflict. */
export function appendEntries(store: Store, item: Item, entries: Entry[]) {
  const { id, repository } = item;
  for (const entry of entries) {
    const { at, author, crew, data, kind } = entry;
    const key = entryKey(item, entry);
    const payload = {
      ...data,
      ...(author === undefined ? {} : { author }),
      id,
      repository,
      ...(kind === "work.blocked" ? { reason: "Blocked in shared journal" } : {}),
    };
    const actor = { address: crew, conversation: null };
    if (kind === "work.finished") {
      closeWorkStarts(store, actor, `${repository}:${id}`);
    }
    if (store.append({ actor, at, key, kind, payload }).duplicate) {
      throw new ReasonedStoreError("work-journal-conflict", id);
    }
  }
}
