---
title: Work sync
read-when: You change `work sync`, the journal branch, the cursor or what a work command does after it records a change
---

## Current state

A project that sets `workSync` shares its work records with its other clones through a journal branch of its Git
remote. `work sync` fetches the branch, reconciles it with the store, imports what the store lacks and pushes the
result. The work commands that record a change run the same sync afterwards, and `work take` imports first. A cursor file in the state directory keeps the
last tip this clone saw and the unresolved conflicts. See [work sync](../reference/commands.md#work-sync) and
[share work through Git](../guides/operations.md#share-work-through-git).

## Decisions

### When it runs

- Sync is off unless the project sets `workSync`. Without it `work sync` is refused before any Git work, and the
  work commands that record a change report `sync` as null (ck-0231).
- A sync removes or rewrites no entry of the local store (ck-0231). It appends the published entries, which can change
  the state of an item, such as by clearing a block
  ([`src/work/journalSync.ts`](../../src/work/journalSync.ts)).
- After a work command, a failure that a retry can clear leaves the sync `pending` and the exit code as it was. Conflicts,
  invalid items and other failures exit 1, because someone has to handle them (ck-0231,
  [sync after a transition](../reference/commands.md#sync-after-a-transition)).
- `work take` imports before it records its start, so that a start by someone else is kept and named instead of becoming a
  conflict. The sync after it uses the same fetch, and a failed import never stops the take
  ([`src/work/journalSync.ts`](../../src/work/journalSync.ts)).
- The push runs the `pre-push` hooks of the repository (ck-0278 D10).

### What it shares

- Each entry has the Git author of the clone that recorded it, as a commit does. It is optional, because earlier
  versions published entries without it, and nothing adds it later, because entries match by content
  ([`src/work/journal.ts`](../../src/work/journal.ts)).
- Sync skips items without a committed work file unless a parent failed to sync (ck-0236 D2).
  For a required pull request it can read the item's branch before merge
  ([`src/work/journalSync.ts`](../../src/work/journalSync.ts)).
- To publish or import changes, the work file must pass the field rules of `check`, match the journal's
  owner and have a compatible status. Otherwise `invalid` lists the cause and unrelated items still
  sync (ck-0229, ck-0236 D3).
- A published item that breaks the journal rules for one item stays published as it is and takes no part in the sync, so
  that one old item does not stop every sync (ck-0236 D1). A valid local item with its ID replaces it. A published file
  that is no journal item refuses the sync.
- Nothing may follow a close, so a sync imports nothing into an item that is closed locally. Otherwise a pruned item
  takes its published history back, and the store refuses every later sync (ck-0268 D4).

### Conflicts

- Entries match by their store key, so an item has one start and one close. A conflict keeps its local form unpublished and returns on every sync until `work sync --resolve` settles it (ck-0231), the
  sides become equal, its work file is gone or the published journal no longer has the item, as when this clone starts a
  fresh branch.
- `conflicts` lists only the items that diverged, which `--resolve` settles once their work file matches. An item that
  depends on a conflicting or invalid one goes to `invalid`, unless it diverged too (ck-0236 D3).
- A resolved item stays held until its resolution is published (ck-0231).

### The journal branch

- When the branch was deleted or renamed after this clone last saw it, the sync starts a fresh one (ck-0229). Its root commit names the
  previous tip in a trailer, and the other clones whose cursor has that tip follow (ck-0230). The trailer keeps
  the tree at one file per item (ck-0230).
- Any other branch that no longer contains the cursor's tip is refused as `work-journal-diverged` (ck-0230). A tip that
  this clone does not hold, even after the fetch, counts as no tip (ck-0236).

## Limits

- A version that does not know the author treats an item with one as breaking the journal rules: it leaves the item out, or
  replaces it with its own form ([share work through Git](../guides/operations.md#share-work-through-git)).
- The journal has no sessions, assignments, messages, reviews or block reasons, which stay in each clone
  ([share work through Git](../guides/operations.md#share-work-through-git)).
- A clone whose cursor has an earlier tip than the one that a fresh branch names follows only when it holds the named commit
  too. Otherwise its sync is refused as `work-journal-diverged` (`fetch` in
  [`src/work/sync.ts`](../../src/work/sync.ts)).
- When the published item is closed, `--resolve ID=published` keeps the entries that only the local item has out of the
  journal, because nothing may follow a close (`union` in [`src/work/sync.ts`](../../src/work/sync.ts)).
