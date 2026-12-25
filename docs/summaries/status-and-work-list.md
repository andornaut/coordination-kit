---
title: Status and work list
read-when: You change the status command, work list or how an item's milestone is derived
---

## Current state

`status` reports what needs attention from the store: pending questions with their options, unread
messages, stale wake servers and the wake pause. `work list` joins the work files on each app's
default branch with the store records into one milestone per item. Both print text, or JSON with
`--format json`.

## Decisions

- `status` writes nothing and performs no network access (ck-0020). It runs no Git command
  (ck-0203).
- `status` accepts the addresses `APP` and `APP/CREW`. An unknown one is refused as
  `address-unknown` (ck-0184).
- An app whose checkout cannot be read stays in the output of `work list` as unavailable, with its
  reason (ck-0055). When a source is unreadable, `status` and `work list` print the partial report,
  then fail: exit 3 with the store's own refusal, else 1 with `status-incomplete` (ck-0200).
- `work list` keeps a store record whose work file is gone, unless the summaries on the default
  branch cover the item, since `summary close` leaves the store alone (ck-0277).
- `work list` resolves an item's owner with the same rules as the other `work` commands (ck-0056).
- An item is proposed, approved, in-progress, ready, done, declined, cancelled or superseded
  (ck-0224). `work list` marks a blocked item, and `work show` gives the reason and the crew that
  can clear it.
- The store's close decides the milestone first, then supersession, then a closing status in the
  work file, then the store's ready or start (ck-0224).
- The released commit that `work close` recorded is the only shipment evidence. `work list` walks no
  Git history (ck-0224).
- An item closed only in its work file has no close time or released commit in the store (ck-0224).
- Coordination Kit records no deployment. Deployment and acceptance follow under the project's own
  process (ck-0224).
- A work file supersedes another only when it is not declined or cancelled (ck-0020). A proposed one
  counts once its item is started (ck-0262).
- Pending questions stay visible in `status` whatever their age. `--since` applies only to
  `work list --state closed` and uses the store's close time, so items closed only in their work
  file are left out (ck-0224).
