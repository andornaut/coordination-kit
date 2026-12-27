---
title: Work and questions
read-when: You change work files, work commands, questions, initialization or closing
---

## Current state

Work files in Git describe the items. The store holds each item's start, assignment, blocks and
close, plus questions and their answers. The `work` and `question` commands manage them, and `check` validates the work files. `init` sets up a Git repository as a root with one project
at `.`.

## Decisions

- Work that gets its own branch, goes to another agent or must survive a restart has a work item. A
  small fix needs none (ck-0251). `proposed` is a valid state (ck-0020).
- `work new` writes the work file of a new item, which the user or agent commits (ck-0220). The item
  belongs to the project's default role without `--role` (ck-0251).
- The kit writes no index of work items, and no work command needs a design page, because `work list` derives the list from the work
  files (ck-0235).
- `check` in a linked worktree of a project's checkout reads the work files of that worktree. The configuration, the
  instructions and the remote still come from the workspace and the primary checkout (ck-0238).
- Work records are keyed by project ID and work ID. The owner role's sessions and the operator may write, except that
  only the session that has an item, or the operator, may drop it; a session of the project at `.` may also assign with `work take --harness`
  ([`work take`](../reference/commands.md#work-take)). The owner is the front-matter `role`, else the
  default role (ck-0251).
- `work take` reads the work file from the local default branch (ck-0199). It starts a `proposed` or
  `approved` item and approves a proposed one (ck-0251).
- A session keeps an item until it is known not to run. Then another session of the role may take it, and with
  `--reassign` at any time (ck-0251).
- `work close` accepts a work file on the default branch that is `done`, `superseded` or `cancelled`
  (ck-0251). A superseded item needs a successor there whose `supersedes` names it, otherwise it is
  refused as `successor-missing` (ck-0046).
- A `done` item closes once it is released: the commit that set `done` is on the remote's default
  branch when a remote exists, and the latest CI run of each name on it passed. The close records that commit (ck-0224). No configuration
  lists the required checks (ck-0213). A checkout has one remote or none, and nothing configures which to use (ck-0212,
  [remote](../reference/configuration.md#remote-and-default-branch)). Only a remote on `github.com` has
  CI to wait for (ck-0222). The wait ends before the close takes the store's writer lock, so that other commands can
  write meanwhile (ck-0213, [`src/work/live.ts`](../../src/work/live.ts)). A commit decides when a run on it failed or is in progress, or when it has runs and none was cancelled. When the released
  commit does not decide, the first of the next 20 commits that does is used (ck-0261, ck-0278 D4). With no runs on the released or later commits, the wait passes after
  120 seconds, or at once with `--ci-timeout 0`; another timeout of 2 minutes or less leaves the item open, as does a
  cancelled run without a deciding later commit ([`src/work/ci.ts`](../../src/work/ci.ts)).
- Questions belong to the asking role on every harness. Any of its sessions or the operator can
  answer or cancel them, without native evidence (ck-0044). Another role is refused as
  `owner-mismatch` (ck-0184).
- A pending question holds back no work item. An item that must wait for the answer is blocked with
  `work block --reason` and cleared with `work unblock` (ck-0278 D2).
- Question IDs default to `q-<address>-<n>`, with `-` for `/` and `_`, one above the highest in
  the store. A retry that must not open a second question passes the ID (ck-0018).
- `question answer` stores the exact answer, closes the question and prints the decision line for
  the agent to add. It never edits the work file, and repeating it prints the line again (ck-0254).
- An answer closes the question also when neither names a work item (ck-0089). Its decision line then has the placeholder
  `D<n>` instead of a number. A different work ID than the question's is
  `work-mismatch`.
- In the text format, a failed answer to a pending question says that the question is still pending, except after a usage error (ck-0089).
- If no existing line answers the question, the new line is numbered one above the work file's
  highest, or `D<n>` when the file cannot be read or several lines answer it (ck-0254). It carries the
  UTC date of the answer (ck-0018).
- Decision text refuses secret shapes, home-directory paths, UUIDs and the local host name, since it
  lands in a public work file (ck-0018).
- New implementation work states its checks and expected evidence in a Verification section directly
  before Outcome (ck-0081). `work new` writes both sections, and `check` does not require them.
- `work list TEXT` finds open and closed items by ID or title with one deterministic ranking
  (ck-0203). Writes still need exact IDs (ck-0074).
- Generated evidence is retired after release unless a current consumer or an open decision needs it
  (ck-0123).
- `init` keeps the configuration of a root with several projects. It writes the links and exclude lines of its checkouts
  and upgrades the kit that the root's `package.json` names. It refuses setup options with `init-options-unsupported` (ck-0258).
- `init` refuses a linked worktree with `checkout-not-primary` (ck-0262).

## Limits

- The CLI does not link a recorded question to a native prompt. `status` shows only that a live Claude session waits for
  an answer. The
  agent checks the owning conversation and presents the recorded question again (ck-0029).
