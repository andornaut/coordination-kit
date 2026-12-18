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
briefs `init` wrote in `docs/roles/` and replace each placeholder with the role's responsibilities
([role briefs](../reference/configuration.md#role-briefs)); `check` reports a declared role without
its brief. A single-role project needs no brief. The landing example uses an existing Git
remote with its default branch published, normally `origin/main`. A local-only checkout can
start an item and write its work file. The candidate and landing workflow needs the remote.

Each role works in its own linked worktree, `.worktrees/<role>` at the root, or
`.worktrees/default` for a project with one role
([role worktrees](../reference/configuration.md#role-worktrees)). Coordination Kit does not create
it and does not write `.gitignore`; add `.worktrees/` there if you want role and item worktrees
untracked. Before a role's first session, add the worktree on a branch of its own and start the
session there:

```sh
git -C "$root" worktree add .worktrees/default -b default
```

Bind each agent session with `ck join APP` ([sessions](getting-started.md#start-or-resume-a-registered-session)).
A command run from a plain shell acts as the operator, `coordination-kit/operator`, and is
recorded as such. A session caller must be active and unheld. The owner verbs (`start`, `ready`,
`pr`, `merge`, `verify`, `cancel`, `replace-dependency`) refuse a session bound to another role
with `not-owner`.

## Find an existing item

Use `ck work list` for the open items with their milestones, and `ck work show ID` for the exact
owner, state, candidate and evidence. If you only know the title or scope, use
`ck work list "Validate input"`: it matches an exact ID first, then a normalized title, then
every query word in the ID or title, among open and closed items. Resolve several matches to an
exact ID before acting. `ck status` reports the pending questions, unread messages and holds that
need attention. See [`work list`](../reference/commands.md#work-list).

## Start and build

Propose a small Ansible change. The owner defaults to the app's default role: its only role, or
its `defaultRole`. Pass `--owner APP/ROLE` for another role. To override the AI stage for one item,
pass `--ai-review required` or `--ai-review off`. The PR stage still applies.

```sh
ck work propose ops-0001 --title "Validate service settings" \
  --description "Reject a blank service name in the role and cover it with a local fixture."
```

Once the user agrees to the work, start it and write its work file.

```sh
ck work start ops-0001
ck work file ops-0001 --write
```

Starting a proposed item is its approval. `work file --write` creates the worktree
`.worktrees/ops-ops-0001` at the checkout root, on a new branch `ops-ops-0001` from the default
branch, and writes the standard [work file](../reference/work-files.md#proposed-items)
`docs/work/ops-0001.md` there, with its row in the design area's work index (`docs/design/ops.md`
in a new project). It returns both paths as JSON and refuses an existing file. Without `--write`,
`work file` prints the work file. Pass `--design AREA` to file the item under another design
area.

Work in that worktree. Keep the scope and dependency references. Fill in Verification before
editing the role: for example, plan the playbook syntax check and a fixture that exercises both
blank and valid names. In Outcome, summarize the checks you ran and their results. Commit the work
file, its index and the implementation together, then check the committed candidate with
`ck check` and the project's normal check commands.

From the worktree, capture the candidate's exact head and branch. Set `candidate_checks` to a
durable check report or CI run for that SHA, preserved where reviewers can read it.

```sh
cd "$root/.worktrees/ops-ops-0001"
git fetch origin
branch=$(git branch --show-current)
head=$(git rev-parse HEAD)
```

If AI review is required, run `ck work ai-review ops-0001 --head "$head"` now
([AI review](ai-review.md#run-and-resolve-a-review)). Use the same base and head for review and
ready.

```sh
ck work ready ops-0001 --branch "$branch" --head "$head" \
  --summary "Rejects blank service names and covers valid names with a fixture." \
  --evidence "${candidate_checks:?}"
ck work show ops-0001
```

`work ready` records the checked head, base, changed paths and evidence reference. It compares
against the configured remote-tracking branch and requires a valid committed work file with the
item's ID, status `approved` or `done` and the item's owner.

Use repeatable `--depends-on [APP:]WORK_ID` at proposal time for existing prerequisites, such as
`--depends-on ops-0001`. A dependent item can start once its prerequisites land. Use
`work cancel ID --reason TEXT` to decline or cancel an item, and
`work replace-dependency ID --dependency [APP:]WORK_ID --replacement [APP:]WORK_ID` to replace a
prerequisite.

## Review and merge

Set the optional `review` array in `coordination-kit.json`. Omit it or use `[]` to disable
review. Include each stage at most once. When using both, put
[AI review](ai-review.md#configure-a-review) first, then `{"type": "pr"}`. AI runs before ready.
The PR stage controls how the ready candidate merges.

- **Without PR review**, run `ck work merge ID` after checks and authorization to push. It
  fast-forwards the configured remote branch to the exact candidate. With `requiredChecks`
  configured, it first requires them to have passed on the candidate head.
- **With PR review**, push the candidate branch when authorized. Run `ck work pr ID` to open a
  pull or merge request for that branch and head, or link an existing one with
  `ck work pr ID --number N`. Complete review in the forge. A person can merge there, or the
  owner can run `ck work merge ID`. The forge enforces its approvals, checks and branch
  protections.

If the head changes, repeat the required checks and AI review and record a new ready candidate.
Confirm the forge is reviewing the current head. After an ambiguous submission, check the forge
or target branch before retrying. If the merge policy changes before merge and the target stays
the same, run `work ready` again with the same head and `--refresh-policy`.

The forge and project come from the remote's URL: GitHub on `github.com` through the locally
authenticated `gh` CLI, otherwise GitLab, including a self-managed host, through `glab`.
`remote` defaults to `origin`, and the
[default branch](../reference/configuration.md#default-branch) is the one the remote's HEAD ref
names. [`requiredChecks`](../reference/configuration.md#required-checks) names the checks that must
pass, and the PR stage's optional `mergeMethod` is GitHub's merge method: `merge`, `squash` or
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
          "skill": "global:coordination-work-review"
        }
      ]
    },
    { "type": "pr", "mergeMethod": "squash" }
  ],
  "remote": "origin",
  "requiredChecks": ["test"]
}
```

## Follow the merge to landing

Run `work verify ID` as the owner after the merge, whether the agent submitted it or a person
merged in the forge. The command refreshes the target and checks the actual integrated SHA. For
a squash merge, it uses the provider's exact head and merge evidence plus the Git target. With
required checks configured, it reads their results for the **merged SHA**. Use distinct check
names if a workflow must run after a fast-forward to the default branch. A pending, failed or
unavailable check leaves the item `merged`. At a safe boundary, rerun verification or prepare a
fix-forward candidate under the same review policy.

Without required checks, the owner runs the project's checks on the integrated SHA and passes
their evidence with `--evidence REF`; without it, `work verify` records the merge commit. An item
reaches `landed` only once the target and evidence are present. A release, host rollout or game
departure remains a separate action under the project's policy.

For an item without a PR stage, once the project authorizes the push, run the following. Set
`landing_checks` to the evidence reference of the landing checks for the integrated SHA.

```sh
ck work merge ops-0001
# Run the project's landing checks for the integrated SHA.
ck work verify ops-0001 --evidence "${landing_checks:?}"
ck work show ops-0001
```

Look for `landed` and retain the evidence with the project. Run any deployment or Ansible
rollout through the project's separately authorized process.

## Add a second agent

Choose the roles when you initialize the project: each role becomes `APP/ROLE`, and adding roles
later changes the role keys the registry holds. For two agents in a checkout named `ops`, run:

```sh
ck init --role maintainer --role implementation
```

`init` writes `docs/roles/maintainer.md` and `docs/roles/implementation.md` and records the
first role, `maintainer`, as the app's `defaultRole`, which
`msg send --to ops --default-role` and `join ops --default-role` use; elsewhere `ops` means both
roles. Both agents use the same primary root and
installed CLI. Each runs `join` once in its own session, which also syncs the managed
skills for its harness:

```sh
ck join ops/maintainer
```

```sh
ck join ops/implementation
```

Without `--owner`, `work propose` records the default role, `ops/maintainer`; pass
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

Anyone can read the message, its state and its wake diagnostics with `ck msg peek "$message_id"`.
The durable inbox works when a wake is unavailable. A message stays open until the recipient
closes or transfers it ([messages](../reference/messages.md)). Record pull request approvals in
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

`work sync` fetches and fast-forwards the app's journal branch on its remote, `origin` unless
`remote` is configured: `coordination-kit-work` for an app at its checkout root, or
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

Run `ck work compact` offline to reduce settled items to terminal receipts for the next sync. The
local journal and Git history retain earlier details. Receipts preserve outcomes, dependency
identity and landing proof. Repeating compaction does not reopen or discard active items.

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
