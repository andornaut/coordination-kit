# Work items

This directory records requests, approved scope, decisions and outcomes. Each request has one
file, `<id>.md`; `ck work list` lists the open ones. Live progress (start, blocks, ready and
finish) is recorded in the coordination store with the `work` verbs.
The [summaries](../summaries/README.md) replace the oldest closed items and keep their IDs taken. Read them
first; a work file here that closed later wins where the two differ, and one not closed is planned work.
See the [documentation index](../README.md) for the operating guides.

Use the [work-file format](../reference/work-files.md#work-item-structure) for front matter and sections,
including the [Verification plan](../reference/work-files.md#verification).

- Work that gets its own branch, goes to another agent or must survive a restart gets a work file; a
  small fix needs none. A request not yet approved is a `proposed` stub; a refused one becomes `cancelled`, and an approved one `approved`.
- Only `main` edits approved scope. Approval, or a `proposed` stub, commits the work-file stub on
  `main`, and that commit allocates the ID.
- Workers edit only their own work file and the design prose that ships with their feature.
  Integration sets `status: done` in the merge.
- A changed or reverted decision is a new work item with `supersedes`. A finished item's outcome
  is never rewritten.
- Work files are public: no session IDs, hostnames, local home-directory paths or quoted
  conversation, only short approval references.
- This repository has no `coordination-kit.json`, so neither `make lint` nor CI runs
  [`check`](../reference/work-files.md) on these files.
- Docs-only changes run only the attribution and lint checks.
- Work files are not part of the npm package.
