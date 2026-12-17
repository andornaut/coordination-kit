# Standalone projects

Use Coordination Kit in one Git repository to record what a person approved, what changed
and which revision passed the project's checks. For an Ansible Control repository, the work
file can travel with the playbook or role change in Git. The task journal records approval,
candidate evidence and landing evidence. The project's own checks, CI and rollout procedures
remain in charge. Delivery Kit is optional.

Set `--role ROLE` on task writes when you need explicit attribution. Without a
role or a registered conversation available for attribution, commands use the
configured maintainer or the recorded task owner. A configured hold still
applies to the relevant role.

## Install and initialize

Follow the [standalone quickstart](getting-started.md#set-up-a-standalone-project) to install
the CLI and run bare `ck init`. It infers the project ID,
configures the `maintainer` role and leaves review disabled. Set review stages in
`coordination-kit.json` after initialization. Use the
[CLI helper](getting-started.md#define-the-cli-helper) with the primary checkout as its root
even in a task worktree. Native registration is optional for task commands.

Commit `coordination-kit.json` and the ignore rule. Back up the ignored `.coordination-kit/`
directory separately. Share one primary checkout and its runtime state across the repository's
linked worktrees. The landing example uses an existing Git remote with its default branch
already published, normally `origin/main`. A local-only checkout can record approval and
generate the work file. The candidate and landing workflow needs the configured Git target.

## Set up an external install

Use an external install when you share a source repository with people who do not
use Coordination Kit. Keep the verified archive and bootstrap CLI from
[Get the CLI](getting-started.md#get-the-cli) outside the checkout. Set `cli` to
that CLI and confirm that `init --help` lists `--external`. Run these commands
from the primary checkout.

```sh
node "$cli" init --external
```

Use the printed directory for the [archive pin](getting-started.md#install-pinned-archives-in-a-checkout).
Write `tool-pins.json` there. Set `external_dir` to the printed `externalRoot`
and `kit_dir` to the directory holding the verified archive. From the source
checkout, install the pinned package and start from the target conversation.

```sh
node "$cli" --external-root "$external_dir" tools install --archives "$kit_dir"
ck_external() {
  node "$external_dir/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --external-root "$external_dir" "$@"
}
ck_external project register
ck_external session start
```

Run registration from the target conversation so Coordination Kit can infer the
harness and native ID. Include the external `AGENTS.md` in the agent's startup
instructions.

The default install lives under
`${XDG_DATA_HOME:-$HOME/.local/share}/coordination-kit/projects/`.
Linked worktrees share it. An explicit `--external-root DIR` selects a custom
directory. Otherwise discovery checks the project's own configuration, then
the default external location, then `COORDINATION_KIT_EXTERNAL_ROOT`.
For a nonstandard Git target, pass `--remote REMOTE --default-branch BRANCH`
to init. The default is `origin` and its locally recorded default branch,
or `main` if that ref is unavailable.
If the shell already selects a workspace with `COORDINATION_KIT_ROOT`, pass
`--external-root DIR` to target the external install for `session start`.

Use `task work-file --write` for the private work file. Use `task ready` and
`task verify` with the same exact Git evidence as a repository-managed
install. Coordination records stay local, and `work sync` is unavailable.
Land source using the team's usual process, or explicitly use `task merge`
for a source-only fast-forward push. External installs do not create or link
review PRs. Run your usual `git fetch` when you want ready or verify to use
updated remote-tracking refs.

## Find an existing task

Use `ck task list` for task status and `ck task show ID` for the exact owner, approvals, candidate
and evidence. The workspace-wide `ck status` reports tracked work files. If you only know the title or scope, use `ck task find "Validate input"`. Resolve
multiple matches to an exact ID before acting. See [task discovery](../reference/commands.md#task-and-work-discovery).
For registered teams, `ck msg status ID` reports message disposition.

<a id="approve-and-build"></a>

## Start and build

Propose a small Ansible change. In a single-role project the owner defaults to `maintainer`.
In a multi-role project pass `--owner ROLE`. To override the AI stage for one task,
pass `--ai-review required` or `--ai-review off` to `task propose`. The PR stage still applies.

```sh
ck task propose task-0001 --title "Validate service settings" \
  --description "Reject a blank service name in the role and cover it with a local fixture."
```

```sh
ck task start task-0001
ck task work-file task-0001 --write
```

If your workflow uses a separate build decision, record it with
`task approve ID --approval REF` before starting. Merge review follows the
project's configured policy.

Run `task work-file --write` from the task checkout. It creates `docs/work/task-0001.md`
there. Keep the generated scope and dependency references. Fill in Verification
before editing the role. For example, plan the project's playbook syntax check and a fixture
that exercises both blank and valid names. In Outcome, summarize the checks you ran and their
results. Commit the work file and implementation together, then check the committed candidate
using the project's normal check commands.

From the candidate branch, capture its exact head and branch. Set `candidate_checks` to a
durable check report or CI run for that SHA. Preserve the referenced report where reviewers
can read it.

```sh
git fetch origin
branch=$(git branch --show-current)
head=$(git rev-parse HEAD)
```

If AI review is required, run `ck task review task-0001 --head "$head"` now.
Use the same base and head for review and ready.

```sh
ck task ready task-0001 --branch "$branch" --head "$head" \
  --summary "Rejects blank service names and covers valid names with a fixture." \
  --evidence "${candidate_checks:?}"
ck task show task-0001
```

`task ready` records the checked head, base, changed paths and evidence reference. It reads
the configured remote-tracking branch for the comparison. See the
[work-file format](../reference/work-files.md#verification) for more detail.

Use repeatable `--depends-on TASK_ID` at proposal time for existing prerequisites. Dependent
tasks can start after those prerequisites land. Record explicit decisions when closing or
replacing a prerequisite with `task close` and `task replace-dependency`.

## Review and merge

Set the optional `review` array in `coordination-kit.json`. Omit it or use
`[]` to disable review. Include each stage at most once. When using both,
put [AI review](ai-review.md#configure-a-review) first, then `{"type": "pr"}`.
AI runs before ready. The PR stage controls how the ready candidate merges.

- **Without PR review**, run `ck task merge ID` after checks and authorization
  to push. It fast-forwards the configured remote branch to the exact candidate.
- **With PR review**, push the candidate branch when authorized. Run
  `ck task open-review ID` or link an existing PR or MR for that branch and
  head with `ck task link-review ID --number N`. Complete review in the forge.
  A human can merge there, or an authorized owner can run `ck task merge ID`.
  The forge enforces its approvals, checks and branch protections.

If the head changes, repeat the required checks and AI review and record a new
ready candidate. Confirm the forge is reviewing the current head. After an
ambiguous submission, check the forge or target branch before retrying.
If the merge policy changes before merge and the target stays the same, run
`task ready` again with the same head and `--refresh-policy`.

The example requires AI review followed by a GitHub PR. For PR alone,
use `"review": [{"type": "pr"}]` with the same integration. GitHub uses the locally
authenticated `gh` CLI. GitLab uses `glab`. Optionally configure `hostname` for a self-managed
GitLab instance. `defaultBranch` and `remote` default to `main` and `origin`.
Set GitHub's optional `mergeMethod` to `merge`, `squash` or `rebase` when the project
uses a specific method.

```json
{
  "schema": 1,
  "project": { "id": "examples", "roles": ["maintainer", "implementation"] },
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
    { "type": "pr" }
  ],
  "defaultBranch": "main",
  "remote": "origin",
  "integration": {
    "provider": "github",
    "repository": "example/examples",
    "requiredChecks": ["test"]
  }
}
```

## Follow the merge to landing

Run `task verify ID` as the owner after merge, whether the merge was submitted by the agent or
performed in the forge. The command refreshes the target and checks the actual integrated SHA.
For a squash merge, it uses the provider's exact head and merge evidence plus the Git target.
When required forge checks are configured, it reads their results for the **merged SHA**.
Verification uses the current check list after proving the merge against its original target.
For older candidates, the committed policy at the recorded base can supply that proof.
Use distinct check names if a workflow must run after a fast-forward to the default branch.
A pending, failed or unavailable check leaves the task in `merged`. At a safe boundary,
rerun verification or prepare a fix-forward candidate under the same review policy.

When the project uses its own CI or local checks, the owner runs the required checks and records
their exact-commit evidence with `task verify ID --evidence REF`. A task only reaches `landed`
after the target and required evidence are present. A GitHub or GitLab release, host rollout or
game departure remains a separate action under that project's policy.

For a task without a PR stage, once the project authorizes the push, run the following.
After merge, run the project's landing checks for the integrated SHA and set `landing_checks`
to their evidence reference.

```sh
ck task merge task-0001
# Run the project's landing checks for the integrated SHA.
ck task verify task-0001 --evidence "${landing_checks:?}"
ck task show task-0001
```

Look for `landed` and retain the evidence with the project. Run any deployment or Ansible
rollout through the project's separately authorized process.

## Add a second agent

In the primary checkout, add `implementation` alongside `maintainer` in
`coordination-kit.json` under `project.roles`. Both agents use the same primary root and
installed CLI. Register each with its real conversation ID. For a Claude role, use
`--harness claude` and its Claude session ID. Add `--worktree PATH` to bind an existing
linked worktree by its path relative to the primary checkout.

```sh
ck project register --role maintainer --harness codex --native-id "${maintainer_thread:?}"
ck project register --role implementation --harness codex --native-id "${implementation_thread:?}"
```

Registration syncs the managed skills for each harness. See
[project skill sync](getting-started.md#sync-project-skills) for upgrades and conflicts. Each
agent runs `ck session start` in its own registered conversation. The CLI uses the native
session ID from the harness environment. If the harness lacks that variable, pass your own
registered ID with `--native-id ID` on each caller-bound command.

After reviewing the candidate evidence, the maintainer can send a follow-up to implementation.

```sh
ck msg send --to implementation --body "Please include the valid-name fixture result in the check report."
```

Implementation pulls its inbox, acts on the request and records handling using the exact
message ID returned by the inbox.

```sh
ck msg inbox --include-body
ck msg done "${message_id:?}" --evidence "${updated_check_report:?}"
```

The maintainer can check handling with `ck msg status "$message_id"`. The durable inbox works
when a wake is unavailable. Follow the [message lifecycle](../reference/store.md#message-lifecycle)
to retain an unresolved message with its owner, reason and next boundary. A message can request
a review or report results. Use `task approve` for a separate build decision. Record PR
approvals in the forge.

To schedule team check-ins, [configure a direct review route](../reference/review.md#review-route)
with the project ID as its host. [Run one review](../reference/review.md#run-one-review) or
pass an occurrence from [an existing scheduler](../reference/review.md#use-an-external-scheduler).

## Share work through Git

Use Coordination Kit 17.0.0 or later.

Run `ck init` in each standalone clone to create its private registry. Use the same
committed project ID everywhere. From the primary checkout run the following commands.

```sh
ck work migrate
ck work sync
```

Migration validates existing local items and prepares an ignored cursor. Repeat it safely
offline. Continue using the task and work commands between synchronizations. Source work
files stay on source branches.

In a shared workspace, invoke the installed CLI directly for each registered repository.

```sh
node "$coordinator_root/node_modules/@andornaut/coordination-kit/dist/cli.js" \
  work migrate --repository-root "$repository_root" --coordinator-root "$coordinator_root"
node "$coordinator_root/node_modules/@andornaut/coordination-kit/dist/cli.js" \
  work sync --repository-root "$repository_root" --coordinator-root "$coordinator_root"
```

Use absolute paths for both roots. Cross-repository parent IDs refer to the other repository
by name. They do not publish its contents or grant access to it.

For standalone prerequisites use `task propose ID --depends-on PROJECT:TASK_ID` with
the usual title and scope. Synchronize the dependency checkout separately and supply
`--dependency-root DIR` to `task start` or `task replace-dependency` for each external
project involved. The CLI checks the local landing record. Missing evidence blocks
the dependent start. Checkout paths stay local. Use bare IDs within the same project.

`work sync` exchanges journal data. It fetches and fast-forwards
`coordination-kit-work` on the ordinary source remote, defaulting to `origin`. The first
sync creates an independent branch. Every reader of the repository can read the shared
items. Trust its writers with work decisions. Restrict branch writes accordingly.
Review titles, scopes, approval references, candidate descriptions, evidence and links for
publication before sharing. Keep private material out of these fields. Session bindings,
messages, dispatch paths, runner data, operational holds, block reasons and unrestricted
workspace evidence references stay local. Standalone candidate and landing evidence that
points to a machine-local file is shown as `local-only` in the shared record. The CLI never
copies the private journal to Git.

Once sharing is active, synchronize the candidate and any build approval before an external
review creation or merge. Those operations check the current shared item immediately
before submission. A later concurrent change can still race the external operation.
Private holds and review policy continue to apply. A workspace item with missing or
incompatible source remains isolated until the source checkout catches up.

Run `ck work compact` offline to select terminal receipts for the next sync. The local
journal and Git history retain earlier details. Receipts preserve outcomes, dependency
identity and landing proof. Repeating compaction does not reopen or discard active items.

### Resolve divergent work

Read the JSON `conflicts` array even on exit 1. Sync leaves each conflicting item and
its dependents unchanged on both sides while exchanging unrelated items. A rejected
push leaves the local journal intact. Retry `ck work sync` to fetch the winning commit.

For duplicate offline claims, keep the losing clone intact. Use `task show ID` or
`work show ID` there to review its scope and evidence. Initialize and synchronize a clean
clone to see the accepted claim. Recreate distinct work there under a fresh ID, carrying
the source changes and dependent references forward explicitly. Verify approval and
candidate identity before resuming. Keep the old checkout until all local work and private
holds have been accounted for. Do not replace journal files, reset the base ref or force
push. If the journal branch disappeared or diverged, restore the accepted history before
retrying. The local `refs/coordination-kit/work-base` ref retains the last observed commit.

### Import a legacy control issue offline

Before retiring the previous installation, stop writes and preserve the old configuration.
Export every control issue comment in ascending numeric ID order from a trusted snapshot.
Verify that the comment count was stable and all pages are present. A task listing lacks
the event chain required to preserve exact approvals. Prepare a local JSON object with
these fields.

| Field      | Value                                                                              |
| ---------- | ---------------------------------------------------------------------------------- |
| `project`  | Original standalone project ID                                                     |
| `issue`    | Numeric control issue ID                                                           |
| `writers`  | Original trusted numeric writer IDs                                                |
| `count`    | Independently verified total comment count                                         |
| `comments` | Complete array of objects with numeric `id`, numeric `user.id` and original `body` |

Keep this archive private. In a separate checkout remove the retired `taskStore` setting,
retain the same roles and project ID, [migrate review settings](upgrading.md#migrate-review-settings),
then run `ck init` and
`ck work migrate --archive FILE`. The importer checks project, ordering, count, attributed
writers, parent batches and chained events offline. Archive provenance depends on the
operator's trusted export. Check IDs, approvals, candidates and open work with `task list`
before the first sync and before retiring the previous installation. Repeating the same
import preserves later local progress. PR review and landing checks still use the
configured forge independently.
