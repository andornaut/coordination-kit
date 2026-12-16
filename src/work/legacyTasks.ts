// Read only an operator-exported archive. The last Issues writer committed batches by
// comment ID and parent, ignoring races lost to an earlier sibling.
import { readJson } from "../core/files/durable.ts";
import { READ_ONLY_CLOCK, Store } from "../store/db.ts";
import { PROJECT_TASK_KINDS } from "../store/projects/tasks.ts";
import { ensure, type StoredEvent } from "../store/types.ts";
import { localItems, validate } from "./journal.ts";

interface Archive {
  project: string;
  issue: number;
  writers: number[];
  count: number;
  comments: { id: number; user: { id: number }; body: string }[];
}

export function legacyTasks(path: string, project: string, roles: readonly string[]) {
  const { comments, count, issue, project: name, writers } = readJson(path) as Archive;
  const invalid = "work-archive-invalid";
  ensure(
    name === project &&
      Number.isSafeInteger(issue) &&
      issue > 0 &&
      Array.isArray(writers) &&
      writers.length > 0 &&
      writers.every((n) => Number.isSafeInteger(n) && n > 0) &&
      Array.isArray(comments) &&
      comments.length === count,
    invalid,
  );
  const marker = "<!-- coordination-kit:tasks:v1\n";
  const committed = new Set([0]);
  const nonces = new Set<string>();
  let head = 0,
    last = 0;
  const events: StoredEvent[] = [];
  for (const { body, id, user } of comments) {
    ensure(Number.isSafeInteger(id) && id > last, invalid);
    last = id;
    if (!writers.includes(user.id) || !body.startsWith(marker)) {
      continue;
    }
    ensure(body.endsWith("\n-->"), invalid);
    const encoded = body.slice(marker.length, -4);
    const bytes = Buffer.from(encoded, "base64");
    ensure(bytes.toString("base64") === encoded, invalid);
    const batch = JSON.parse(bytes.toString("utf8"));
    ensure(
      batch.project === project &&
        committed.has(batch.parent) &&
        typeof batch.nonce === "string" &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(batch.nonce) &&
        !nonces.has(batch.nonce) &&
        Array.isArray(batch.events) &&
        batch.events.length > 0,
      invalid,
    );
    for (const event of batch.events as StoredEvent[]) {
      ensure(
        PROJECT_TASK_KINDS.has(event.kind) &&
          event.actor.nativeId === `github-account:${user.id}` &&
          !event.actor.worker &&
          /^issue-[1-9][0-9]*$/.test(event.payload.id as string) &&
          event.payload.id !== `issue-${issue}`,
        invalid,
      );
    }
    if (batch.parent !== head) {
      continue;
    }
    nonces.add(batch.nonce);
    head = id;
    committed.add(id);
    events.push(...batch.events);
  }
  ensure(events.length > 0, invalid);
  const store = Store.fromEvents(READ_ONLY_CLOCK, events);
  try {
    const items = localItems(store, project, true);
    validate(items, project, roles);
    return items;
  } finally {
    store.close();
  }
}
