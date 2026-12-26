---
title: Work and questions
read-when: You change work files, work commands, questions, initialization, AI review or closing
---

## Current state

Work files in Git describe the items. The store holds each item's start, assignment, blocks,
readiness and close, plus questions and their answers. The `work` and `question` commands manage
them, and `check` validates the work files. `init` sets up a Git repository as a root with one project
at `.`.

## Decisions

- Work that gets its own branch, goes to another agent or must survive a restart has a work item. A
  small fix needs none (ck-0251). `proposed` and `declined` are valid states (ck-0020).
- Every item has a work file, which `work new` writes and the user or agent commits (ck-0220).
  Without `--role` it belongs to the project's default role (ck-0251).
- Work records are keyed by project ID and work ID. Only a session of the owner role or the operator may
  write. The owner is the front-matter `role`, else the default role (ck-0251).
- `work take` reads the work file from the local default branch (ck-0199). It starts a `proposed` or
  `approved` item and approves a proposed one (ck-0251).
- An item belongs to a session only while that session runs. After that another session of the role
  may take it (ck-0251).
- `work close` accepts a work file on the default branch that is `done`, `superseded` or `cancelled`
  (ck-0251). A superseded item needs a successor there whose `supersedes` names it, otherwise it is
  refused as `successor-missing` (ck-0046).
- A `done` item closes once it is released: the commit that set `done` is on the remote's default
  branch and every CI run on it passed. The close records that commit (ck-0224). When the commit has
  no runs (ck-0261), or a run was cancelled and none failed, the first later commit with a complete
  result decides. Without one, a commit with a cancelled run stays open (ck-0278 D4).
- Questions belong to the asking role on every harness. Any of its sessions or the operator can
  answer or cancel them, without native evidence (ck-0044). Another role is refused as
  `owner-mismatch` (ck-0184).
- A pending question holds back no work item. An item that must wait for the answer is blocked with
  `work block --reason` and cleared with `work unblock` (ck-0278 D2).
- Question IDs default to `q-<role>-<n>`, one above the highest in the store. A retry that must not
  open a second question passes the ID (ck-0018).
- `question answer` stores the exact answer, closes the question and prints the decision line for
  the agent to add. It never edits the work file, and repeating it prints the line again (ck-0254).
- An answer without a work ID also closes the question (ck-0089). Its decision line has the
  placeholder `D<n>` instead of a number. A different work ID than the question's is
  `work-mismatch`.
- A failed answer to a pending question says that the question stays pending and withholds wakes
  (ck-0089).
- The decision number is one above the highest in the work file (ck-0254), and the line carries the
  UTC date of the answer (ck-0018).
- Decision text refuses secret shapes, home-directory paths, UUIDs and the local host name, since it
  lands in a public work file (ck-0018).
- New implementation work states its checks and expected evidence in a Verification section directly
  before Outcome (ck-0081). `work new` writes both sections, and `check` does not require them.
- `work list TEXT` finds open and closed items by ID or title with one deterministic ranking
  (ck-0203). Writes still need exact IDs (ck-0074).
- Generated evidence is retired after release unless a current consumer or an open decision needs it
  (ck-0123).
- `init` keeps the configuration of a root with several projects and only writes the managed `AGENTS.md`
  sections there. It refuses setup options with `init-options-unsupported` (ck-0258).
- A command in a linked worktree uses the primary checkout's configuration and store. `init` refuses
  there with `checkout-not-primary` (ck-0262).
- AI review is optional and reads its policy and the item's scope from the default branch (ck-0182).
  A result counts only for the same base, revision, scope and policy, so a change to any of them
  needs a new review. Forge reviews and merges follow the project's own procedure (ck-0220).

## Limits

- The CLI records no native prompt identity and cannot tell whether a prompt is still visible. The
  agent checks the owning conversation and presents the recorded question again (ck-0029).
