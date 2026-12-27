# Work items

This directory records requests, approved scope, decisions and outcomes. Each request has one
file, `<id>.md`; `coordination-kit work list` lists the open ones. Live progress is recorded in
the coordination store with the `work` verbs.
The [summaries](../summaries/README.md) replace the oldest closed items and keep their IDs taken. Read them
first; a work file here that closed later wins where the two differ, and one not closed is planned work.
See the [documentation index](../README.md) for the operating guides.

Use the [work-file format](../reference/work-files.md#work-item-structure) for front matter and sections,
including the [Verification plan](../reference/work-files.md#verification).

- Work that gets its own branch, goes to another agent or must survive a restart gets a work file; a
  small fix needs none. A request not yet approved is a `proposed` stub; a refused one becomes `cancelled`, and an approved one `approved`.
- The work file on the project's default branch is authoritative. `work new` allocates the ID and
  writes the stub without committing it. Commit the file there before using the other `work`
  verbs. Approval sets `status: approved` and `approved` there, or `work take` approves a proposed
  item.
- Workers edit only their own work file and the design prose that ships with their feature. The
  worker sets `status: done` with the finished change and records its outcome. After the change
  lands, `work close` records closure once its release checks pass.
- A changed or reverted decision uses a new decision line whose `supersedes` names its predecessor;
  a replacement work item uses front-matter `supersedes`. A finished item's outcome is never
  rewritten.
- Work files are public: no session IDs, hostnames, local home-directory paths or quoted
  conversation, only short approval references.
- This repository has no `coordination-kit.json`, so `coordination-kit check` is unavailable here.
  `npm run lint:docs` runs `scripts/docs-check.ts`, which checks work files and summaries with the
  kit's own work-file checks; `make lint` runs that script and CI runs `make lint`.
- Docs-only changes run only the attribution and lint checks.
- Work files are not part of the npm package.
