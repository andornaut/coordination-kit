# Standalone projects

Use Coordination Kit in one Git repository to record what a person approved, what changed and
which revision passed the project's checks. A standalone project is one app at `.`. For an
Ansible control repository, the work file travels with the playbook or role change in Git, and
the store records the start, candidate evidence and landing evidence. The project's own checks,
CI and rollout procedures remain in charge. Delivery Kit is optional.

## Install and initialize

Follow the [standalone quickstart](getting-started.md#set-up-a-standalone-project) to install
the CLI and run `ck init`. Use the [CLI helper](getting-started.md#define-the-cli-helper) with
the primary checkout as its root, including from an item's worktree. The linked worktrees share
the primary checkout's runtime state. After a kit upgrade, the next `role join` refreshes the
managed section `init` wrote in the untracked `AGENTS.md`; there is no need to rerun `init`.

Commit `coordination-kit.json` and `.gitignore`. With several roles, also commit the role
instructions `init` wrote in `docs/roles/` and replace each placeholder with the role's
responsibilities ([instructions](../reference/configuration.md#instructions)); `check` reports a
declared role without them. A single-role project needs none. The landing example uses the
checkout's one Git remote with its default branch published, normally `origin/main`. A local-only
checkout can start an item and write its work file. The candidate and landing workflow needs the
remote.

Every role's session runs in the primary checkout on the default branch
([role directories](../reference/configuration.md#role-directories)). A role edits there only to
integrate, fast-forward only, and for bookkeeping; each change is made in a worker worktree at
`.worktrees/<work-id>` on branch `<work-id>`.

Bind each agent session with `ck role join APP` ([sessions](getting-started.md#start-or-resume-a-registered-session)).
A command run from a plain shell acts as the operator, `coordination-kit/operator`, and is
recorded as such. A session caller must be active and unheld. The owner verbs (`start`, `block`,
`ready`, `verify`, `cancel`) refuse a session bound to another role with `not-owner`.

## Find an existing item

Use `ck work list` for the open items with their milestones, and `ck work show ID` for the exact
owner, state, candidate and evidence. If you only know the title or scope, use
`ck work list "Validate input"`: it matches an exact ID first, then a normalized title, then
every query word in the ID or title, among open and closed items. Resolve several matches to an
exact ID before acting. `ck status` reports the pending questions, unread messages and holds that
need attention. See [`work list`](../reference/commands.md#work-list).

## Start and build

Write a small Ansible change as a new item. The owner defaults to the app's default role: its
only role, or its `defaultRole`. Pass `--owner APP/ROLE` for another role. To override the AI
stage for one item, pass `--ai-review required` or `--ai-review off`.

```sh
ck work new ops-0001 --title "Validate service settings" \
  --scope "Reject a blank service name in the role and cover it with a local fixture." \
  --approved "user, 2026-12-18"
```

`work new` writes the standard [work file](../reference/work-files.md#new-items)
`docs/work/ops-0001.md` and returns its path as JSON. Without `--approved` the file says
`status: proposed`. Commit the file to the default branch; the item exists from then on. Once the user agrees to the work,
start it and create its worktree.

```sh
git add docs/work/ops-0001.md
git commit -m "Add ops-0001"
ck work start ops-0001
git worktree add -b ops-0001 .worktrees/ops-0001
```

Work in that worktree. Keep the scope. Fill in Verification before editing the role: for example,
plan the playbook syntax check and a fixture that exercises both blank and valid names. In
Outcome, summarize the checks you ran and their results. Commit the implementation and the work
file's updates together, then check the committed candidate with `ck check` and the project's
normal check commands. Record each check by reference, such as a CI run or a durable report
preserved where reviewers can read it.

If AI review is required, run `ck work ai-review ops-0001` from the worktree now
([AI review](ai-review.md#run-and-resolve-a-review)), then record the candidate ready.

```sh
cd "$root/.worktrees/ops-0001"
ck work ready ops-0001 \
  --summary "Rejects blank service names and covers valid names with a fixture." \
  --evidence "${candidate_checks:?}"
ck work show ops-0001
```

`work ready` records the summary and evidence references on the item. Use `work cancel ID` once
the work file on the default branch says `cancelled`. To make an item wait for another, name the
prerequisite under `depends-on` in its work file.

## Review and merge

Set the optional `review` array in `coordination-kit.json` to run
[AI review](ai-review.md#configure-a-review) before ready. Omit it or use `[]` to disable review.
This example reviews every item:

```json
{
  "schema": 2,
  "apps": {
    "ops": { "path": "." }
  },
  "review": [
    {
      "type": "ai",
      "runByDefault": true,
      "blockOnFail": true,
      "maxRounds": 2,
      "reviewers": [
        {
          "name": "correctness",
          "model": { "codex": "gpt-6.3-astra", "claude": "opus" },
          "skill": "work-review"
        }
      ]
    }
  ]
}
```

Merge the ready candidate by the project's procedure. Coordination Kit takes no forge action. To
merge directly, fast-forward the default branch to the exact candidate after checks and
authorization to push, and push it. To merge through a pull request, push the candidate branch
when authorized, open the pull request and complete review in the forge, which enforces its
approvals, checks and branch protections. If the head changes, repeat the checks and AI review and
record a new ready candidate. After an ambiguous submission, check the forge or target branch
before retrying.

## Release and close

An item is done once it is released: its work file says `done` on the default branch, that commit
is pushed, and every CI run on it passed. Mark the work file done in the candidate, so the merge
carries it. Once the project authorizes the push, run the following from the primary checkout:

```sh
git merge --ff-only ops-0001
git push origin main
ck work verify ops-0001
ck work show ops-0001
```

`work verify` finds the released commit, the newest commit on the
[default branch](../reference/configuration.md#remote-and-default-branch) that set the work file to
`done`, and requires it on the remote's default branch. It waits for every
[CI](../reference/configuration.md#ci) run on that commit, reached through the locally
authenticated `gh` CLI at the GitHub repository the remote's URL names, then closes the item and
records the commit. A run that failed or still runs when the wait ends leaves the item open and
reports the runs under `ci`. At a safe boundary, rerun verification or prepare a fix-forward
candidate under the same review policy. When the commit has no CI runs, the wait gives the forge
120 seconds to report them and then passes.

Look for `finished` with `finishedStatus: done` and the released `commit`. Run any deployment or
Ansible rollout through the project's separately authorized process.

## Add a second agent

Choose the roles when you initialize the project: each role becomes `APP/ROLE`, and adding roles
later changes the role keys the registry holds. For two agents in a checkout named `ops`, run:

```sh
ck init --role maintainer --role implementation
```

`init` writes `docs/roles/maintainer.md` and `docs/roles/implementation.md` and records the
first role, `maintainer`, as the app's `defaultRole`, which
`msg send --to ops --default-role` and `role join ops --default-role` use; elsewhere `ops` means both
roles. Both agents use the same primary root and
installed CLI. Each runs `role join` once in its own session, which also syncs the managed
skills for its harness:

```sh
ck role join ops/maintainer
```

```sh
ck role join ops/implementation
```

Without `--owner`, `work new` names the default role, `ops/maintainer`; pass
`--owner ops/implementation` for the other role. After reviewing the candidate evidence, the
maintainer can send a follow-up to implementation.

```sh
ck msg send --to ops/implementation \
  --body "Please include the valid-name fixture result in the check report."
```

Implementation pulls its inbox, acts on the request and records handling with the exact message
ID the inbox returned.

```sh
ck msg inbox
ck msg close "${message_id:?}" --evidence "${updated_check_report:?}"
```

Anyone can read the message, its state and its wake diagnostics with `ck msg show "$message_id"`.
The durable inbox works when a wake is unavailable. A message stays open until the recipient
closes it ([messages](../reference/messages.md)). Record pull request approvals in
the forge.

## Share work through Git

Work sync is off unless the app enables it. Set `workSync` on the app in the committed
`coordination-kit.json` and commit it:

```json
{
  "schema": 2,
  "apps": { "dashboard": { "path": ".", "workSync": true } }
}
```

Without it, `work sync` refuses with `work-sync-disabled`. Run `ck init` in each clone to create
its private registry. The committed `coordination-kit.json` keeps the same app ID everywhere. From
the primary checkout run:

```sh
ck work sync
```

The first sync validates existing local items and creates an ignored cursor. In a shared
workspace, pass the app: `ck work sync dashboard`.

With `workSync` set, every work command that records a change (`work new`, `start`, `block`,
`unblock`, `ready`, `verify` and `cancel`) runs the sync after recording it and reports the result
as `sync` in its output. Work stays offline first: a failed sync never undoes the recorded change.
A remote the sync cannot reach, a journal branch that keeps moving while it pushes, or another
sync running at the same time leaves `sync.status` `pending` and the command exits as usual; the
next transition or `ck work sync` retries. Conflicts, invalid work files and every other failure, including refused credentials,
need handling: `sync.status` is `problems` or `refused` and the command exits 1. See
[sync after a transition](../reference/commands.md#sync-after-a-transition).

Work files travel on the default branch like any source file. The journal carries what the store
records about each work-file item: its start and parent, blocks, ready and finish, with the
released commit of a done item. Sync accepts an item from another clone only when it matches the
work file on this clone's default branch in owner and status, so pull the default branch before
syncing; a mismatch is a conflict until the branches agree.

`work sync` fetches and fast-forwards the app's journal branch on the checkout's only remote:
`coordination-kit-work` for an app at its checkout root, or
`coordination-kit-work-APP` for an app in a subdirectory, so apps sharing a checkout keep separate
journals. The first sync creates an independent branch, with no history shared with the default
branch. Each fetch and push updates the remote-tracking ref, so `git log
origin/coordination-kit-work` shows the journal as of the last sync. Every reader of the repository can read
the shared items, so trust its writers with work decisions and restrict branch writes
accordingly. Session bindings, messages, dispatch paths, holds, block reasons, ready summaries
and evidence references stay local. The CLI never copies the private journal to Git.

### Resolve divergent work

Read the JSON `conflicts` and `invalid` arrays when sync exits 1; unrelated items synced. A
rejected push leaves the local journal intact. Retry `ck work sync` to fetch the winning commit.

When this clone and the published journal both changed an item since this clone last synced, such
as two offline starts where the other clone then cancelled the item, sync keeps the local form,
does not publish it and lists the item in `conflicts`; each item that depends on it is listed in
`invalid` as `work-parent-conflict`. The item stays there on every sync until you settle it:

```sh
ck work sync --resolve sk-0001=published
```

`published` imports the published entries this clone lacks, such as the cancel, as new local
entries; a start or close this clone already recorded stays. `local` publishes this clone's form
in place of the published one, and the other clone then reports the item as a conflict to
resolve. Neither removes a local entry. Only an item sync reported as a conflict can be resolved
(`work-resolve-unneeded` otherwise), and it stays a conflict until the resolution is published.

An item whose work file on main differs from the journal in owner or status is listed in
`invalid` as `work-file-mismatch` until the default branches agree: pull the default branch and
sync again. A work file that breaks `check`'s field rules, such as an `owner` that names no role
of the app, is listed in `invalid` with the rule; fix the file and sync again. `--resolve` settles
neither. An item whose work file is not on the default branch, such as one whose file was
deleted, is not shared and not reported.

The base of each sync is the tip that the clone's cursor, `.coordination-kit/work-sync-<hash>.json`,
records; the local `refs/coordination-kit/work-base` ref, or `refs/coordination-kit/work-base-APP`
for an app in a subdirectory, keeps it reachable. When the journal branch was deleted or renamed
after that, sync starts a fresh branch from this clone's items, records the old tip in the root
commit's `Coordination-Kit-Previous-Tip` trailer and reports it as `newJournal.previousTip`.
Items of the old journal that the current rules refuse, such as an item whose ID is not a work
ID, are ignored. A cursor tip this clone no longer holds counts as none, as on a first sync.
Another clone whose cursor records that tip, or an earlier tip it contains, follows the fresh
branch: it reports the same `newJournal`, publishes its own items on the fresh branch and syncs
as usual from then on. A clone that saw a different tip refuses the fresh branch with
`work-journal-diverged`, as it refuses a branch rewritten so it no longer contains its tip:
restore the accepted history, or move that clone's cursor aside, before retrying. Do not replace
journal files or force push. A local item that breaks the journal's rules refuses with
`work-journal-invalid`, whose `reason` names where it was read, the item and the rule.
