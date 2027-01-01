---
title: Storage and history
read-when: You change the store, its layout, journal replay or pruning
---

## Current state

Every root has the same layout: `coordination-kit.json` at the root and the state in the ignored
`.coordination-kit/` directory. The store is one journal of hash-chained event batches in
`.coordination-kit/coordination/journal/batches/`, with indexes built in process.

## Decisions

- The batch files are the only authority for store records, one file per transaction, and one for all the events that a
  prune keeps (ck-0221).
  `project add --move` writes both the source and target journals
  ([projects of another workspace](../reference/commands.md#projects-of-another-workspace)).
- A sent message is immutable and stored by its exact ID. A session of the recipient role takes it, and the role or the operator closes it, as separate events (ck-0251). The event
  of a session that leaves its role closes the messages to that session alone, and that of a moved project those that moved.
- Each root has a single journal in its primary checkout. A command in a linked worktree uses the configuration and the
  journal there (ck-0262).
- The store uses files and in-process projections, without SQLite (ck-0083).
- The journal is append-only, and the projections are rebuilt from it each time the store opens.
  Only `store prune` replaces it (ck-0221).
- A process that keeps the store open reads the whole journal again after a prune replaced it (ck-0221).
- Transitions over several records of one store commit in one transaction under an exclusive writer lock. A
  writer that waits longer than five seconds gets the transient `journal-busy` (ck-0221).
- Projections have one applier per event kind. An event of a kind without an applier is still
  chained, so a projection added later picks up existing events on the next open (ck-0017).
- A rename rewrites no event. A `name.renamed` event records it, and reads map the names in recorded fields through it,
  while bodies and other free text keep the old name. The journal is the only source of a former name; the
  configuration holds none (ck-0216, [`src/store/renames.ts`](../../src/store/renames.ts)).
- Journals written since the rename of ck-0251, which needed a migration, stay readable without another one (ck-0254). `hold.set`,
  `hold.released` and `app.retired` project nothing (ck-0260), and the earlier question kinds still
  supply the answers they record.
- No native harness call runs inside a store transaction (ck-0017). A wake is claimed in one
  transaction, delivered outside it and completed in another.
- `store prune` runs in one pass without a preview, because it removes only records that ended, and a write after the
  preview would make its plan stale (ck-0198). Under the writer lock it writes the
  events with live state to a fresh journal and swaps it in by rename. An interrupted prune leaves
  the old or the new journal whole, and the next writer finishes or discards the swap (ck-0221).
- A prune keeps open messages, outstanding wakes, the latest start of each session, open work
  records, the finish of each finished item, the task or item of each registered one-off session, and every event of the other kinds, such as questions, renames and moves (ck-0221). The finish keeps an item closed
  whose work file still has an open status. With
  `--before`, it removes only records that ended before that time (ck-0265).
- Event keys hold no sequence number, because a prune keeps the keys and renumbers the events
  (ck-0262).

## Limits

- A prune removes closed messages with their deduplication keys, so repeating a send with the
  `--key` of a pruned message stores a new message (ck-0221).
