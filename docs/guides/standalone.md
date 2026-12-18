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
the primary checkout's runtime state.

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
recorded as such. A session caller must be active and unheld. The owner verbs (`start`, `commit`,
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
stage for one item, pass `--ai-review required` or `--ai-review off`. The PR stage still applies.

```sh
ck work new ops-0001 --title "Validate service settings" \
  --scope "Reject a blank service name in the role and cover it with a local fixture." \
  --approved "user, 2026-12-18"
```

`work new` writes the standard [work file](../reference/work-files.md#new-items)
`docs/work/ops-0001.md` and its row in the design area's work index (`docs/design/ops.md` in a
new project), and returns both paths as JSON. Without `--approved` the file says
`status: proposed`. Pass `--design AREA` to file the item under another design area. Commit both
files to the default branch; the item exists from then on. Once the user agrees to the work,
start it and create its worktree.

```sh
git add docs/work/ops-0001.md docs/design/ops.md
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

Set the optional `review` array in `coordination-kit.json`. Omit it or use `[]` to disable
review. Include each stage at most once. When using both, put
[AI review](ai-review.md#configure-a-review) first, then `{"type": "pr"}`. AI runs before ready.
The PR stage states how the ready candidate merges; Coordination Kit takes no forge action.

- **Without PR review**, fast-forward the default branch to the exact candidate after checks and
  authorization to push, and push it.
- **With PR review**, push the candidate branch when authorized and open a pull or merge request
  for it. Complete review in the forge. The forge enforces its approvals, checks and branch
  protections.

If the head changes, repeat the checks and AI review and record a new ready candidate.
Confirm the forge is reviewing the current head. After an ambiguous submission, check the forge
or target branch before retrying.

The forge is GitHub, reached through the locally authenticated `gh` CLI at the repository the
remote's `github.com` URL names.
The remote is the checkout's only Git remote, and the
[default branch](../reference/configuration.md#remote-and-default-branch) is the one its HEAD ref
names. Merge and verify wait for every [CI](../reference/configuration.md#ci) run on the commit,
and the PR stage's optional `mergeMethod` is GitHub's merge method: `merge`, `squash` or
`rebase`. This example requires AI review followed by a squashed pull request. For PR review alone, use
`"review": [{"type": "pr"}]`.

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
          "skill": "coordination-work-review"
        }
      ]
    },
    { "type": "pr", "mergeMethod": "squash" }
  ]
}
```

## Follow the merge to landing

Run `work verify ID` as the owner after the merge, whether the agent pushed it or a person merged
in the forge. It finds the merge on the default branch: the `merged` stage evidence recorded with
`work commit ID SHA --stage merged`, else the first commit there that sets the work file to
`done`. It waits for every CI run on that commit, records the merge and its verification, and
closes the item. A run that failed or still runs when the wait ends leaves the item open and
reports the runs under `ci`. At a safe boundary, rerun verification or prepare a fix-forward
candidate under the same review policy. When the merge has no CI runs, the wait gives the forge
120 seconds to report them and then passes. A release, host rollout or game departure remains a
separate action under the project's policy.

For an item without a PR stage, once the project authorizes the push, mark the work file done
in the candidate, then run the following from the primary checkout.

```sh
git merge --ff-only ops-0001
git push origin main
ck work verify ops-0001
ck work show ops-0001
```

Look for `finished` with `finishedStatus: done` and retain the evidence with the project. Run any deployment or Ansible
rollout through the project's separately authorized process.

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

Run `ck init` in each clone to create its private registry. The committed
`coordination-kit.json` keeps the same app ID everywhere. From the primary checkout run:

```sh
ck work sync
```

The first sync validates existing local items and creates an ignored cursor. Keep using the work
commands between synchronizations. Work files stay on source branches. In a shared workspace,
pass the app: `ck work sync dashboard`.

`work sync` fetches and fast-forwards the app's journal branch on the checkout's only remote:
`coordination-kit-work` for an app at its checkout root, or
`coordination-kit-work-APP` for an app in a subdirectory, so apps sharing a checkout keep separate
journals. The first sync creates an independent branch. Every reader of the repository can read
the shared items, so trust its writers with work decisions and restrict branch writes
accordingly. Review titles, scopes, candidate descriptions, evidence and links for publication
before sharing. Session bindings, messages, dispatch paths, holds, block reasons and
unrestricted evidence references stay local. Candidate and landing evidence that points to a
machine-local file appears as `local-only` in the shared record. The CLI never copies the private
journal to Git.

Once sharing is active, synchronize the candidate before opening a pull request or merging.
Those operations check the current shared item immediately before submission. A later concurrent
change can still race the external operation. Holds and review policy continue to apply.

### Resolve divergent work

Read the JSON `conflicts` array when sync exits 1. Sync leaves each conflicting item and its
dependents unchanged on both sides while exchanging unrelated items. A rejected push leaves the
local journal intact. Retry `ck work sync` to fetch the winning commit.

For duplicate offline claims, keep the losing clone intact. Use `work show ID` there to review
its scope and evidence. Initialize and synchronize a clean clone to see the accepted claim.
Recreate distinct work there under a fresh ID, carrying the source changes and dependent
references forward explicitly. Verify the item's state and candidate before resuming. Keep the
old checkout until all local work and holds are accounted for. Do not replace journal files,
reset the base ref or force push. If the journal branch disappeared or diverged, restore the
accepted history before retrying. The local `refs/coordination-kit/work-base` ref, or
`refs/coordination-kit/work-base-APP` for an app in a subdirectory, keeps the last observed
commit.
