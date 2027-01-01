---
title: Status and work list
read-when: You change the status command, work list or how an item's milestone is derived
---

## Current state

`status` reports questions, unread messages, sessions, delivery, wakes, work and next steps.
`work list` combines committed work files and store records into one milestone per item.
Both print text by default or JSON with `--format json`.

## Decisions

- `status` writes nothing and reads Git without fetching (ck-0020). It queries GitHub once per project
  with an open item requiring a pull request ([`src/status/pullRequests.ts`](../../src/status/pullRequests.ts)). Session
  checks and launch observation run in parallel before the Git reads, and launch sources have five seconds
  to answer ([`src/commands/status.ts`](../../src/commands/status.ts),
  [`src/launch/status.ts`](../../src/launch/status.ts)).
- `status` accepts the addresses `PROJECT` and `PROJECT/ROLE`. An unknown one is refused as
  `address-unknown` (ck-0184).
- A project whose checkout cannot be read stays in the output of `work list` as unavailable, with its
  reason (ck-0055). When the store, a project or a launch source is unreadable, `status` names it as a problem and exits 1 (ck-0287). A Codex group that cannot be read is the
  problem `group-unverified`, which leaves the exit code at 0.
  `work list` prints the partial report, then fails: exit 3 with the store's own refusal, else 1 with `status-incomplete` (ck-0200).
- `work list` keeps a store record whose work file is gone, unless the summaries on the default branch cover the item, since `summary close` leaves the store alone (ck-0277). Of a
  project that is not configured, it lists only the started, unfinished records.
- `work list` resolves an item's owner with the same rules as the other `work` commands (ck-0056), and shows the owner in the
  store where they refuse with `owner-unresolved`.
- An item is proposed, approved, in-progress, done, cancelled or superseded
  (ck-0224). `work list` marks a blocked item, and `work show` gives the reason and the role that
  can clear it.
- The store's close decides the milestone first, then supersession, then a closing status in the
  work file, then the store's start, then `approved`, else `proposed` (ck-0224).
- The released commit recorded by `work close` is the only shipment evidence (ck-0224).
  `work list` reads the default branch and required pull request branches. It checks history for open items
  with passing required reviews ([`src/status/inventory.ts`](../../src/status/inventory.ts)).
- An item closed only in its work file has no close time or released commit in the store (ck-0224).
- Coordination Kit records no deployment. Deployment and acceptance follow under the project's own
  process (ck-0224).
- For `work list`, a work file supersedes another only when it is not cancelled (ck-0020), and a proposed one once its item
  is started (ck-0262). `work close` accepts a successor of any status.
- Pending questions stay visible in `status` whatever their age. In `work list`, `--since` needs `--state closed` and uses the store's close time, so items closed only in their work
  file are left out (ck-0224).
