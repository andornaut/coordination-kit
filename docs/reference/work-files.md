# Work files

A work file records a request, its approved scope, decisions and outcome in Git.
[`work new`](commands.md#work-new) writes `<project path>/docs/work/<id>.md`.
Commit it on the [default branch](configuration.md#remote-and-default-branch) or, for a required
[pull request](#pull-requests), on the item's branch. Other work commands read the committed file.

The [store](store.md#work-records) records starts, blocks and finishes. [`check`](#check) validates the
files. See the [walkthrough](../guides/getting-started.md#do-a-piece-of-work) or this repository's
[work-file convention](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md).

## New items

`work new` writes a work file with this front matter:

- `id`, the next free one unless given, `title` and `status: proposed`, or `status: approved` with `approved: TEXT` given by
  `--approved TEXT`.
- `role`: the item's role, in a project with several roles.
- `plan: required` with `--plan` or in a project that requires plans, with an empty Plan section after Scope; see
  [plans](#plans).
- `review: required` with `--review` or in a project that requires reviews; see [reviews](#reviews).
- `pr: required` with `--pr` or in a project that requires pull requests; see [pull requests](#pull-requests).

The sections are Scope (`--scope` or `--scope-file`), Decisions (`None yet.`), References (`None yet.`),
Verification and Outcome. The file passes [`check`](#check) as written.

To approve a proposed item, commit `status: approved` and an `approved` reference on the same branch.
Alternatively, [`work take`](commands.md#work-take) approves the item without editing the file.
Only the default branch's `supersedes` takes effect, including for a proposed item once taken.

## Work references

A work reference is `PROJECT:WORK_ID`, such as `dashboard:dash-0001`, wherever a command names an
item: `work` verbs, `--parent` and `--work`. Every one of them also accepts a bare
ID, which resolves to the project whose directory holds the working directory, else to the only
configured project. A bare ID outside every project, with several projects, is
`work-project-required`. A reference to an unconfigured project is `project-unknown`.

A work ID is a lowercase prefix, a dash and a zero-padded sequence of at least four digits, such
as `ck-0001`. The prefix need not match the project ID.

## Work-item structure

Scope describes the required behaviour. Use [decision lines](#decision-lines) to record what you
decided and why. In References, use relative links to related or superseded records and other documents.
Keep the IDs in front matter too so tools can read them.

| Front matter | Content                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------- |
| `id`         | The work ID, such as `ck-0001`; equal to the file name.                                     |
| `title`      | A short imperative title.                                                                   |
| `status`     | `proposed` or `approved` (both open), `done`, `cancelled` or `superseded`.                  |
| `approved`   | Optional. A short approval reference, such as `user, 2026-11-18`; non-empty when present.   |
| `plan`       | Optional. `required`, or `approved (user, YYYY-MM-DD)`; no one else approves a plan.        |
| `review`     | Optional. `required`. The store records the review, so the field never says that it passed. |
| `pr`         | Optional. `required`. GitHub has the state, so the field never says that it was merged.     |
| `related`    | A list of related work IDs.                                                                 |
| `supersedes` | The ID, or a list of IDs, of the items this one replaces; omitted otherwise.                |
| `role`       | The name of the owning role, such as `builder`, without its project; optional.              |

Without `role` the item belongs to the project's default role. An item whose `role` names none of the project's
roles is refused with `owner-unresolved`, and `check` reports it as `field-invalid`.

## Plans

To require approval before coding, use `work new --plan` or set `plan: required` on an open item.
Set `"plan": { "required": true }` in [`coordination-kit.json`](configuration.md#projects-and-roles)
to cover all open items in the project, including those without the field.

1. The agent that takes the item writes the approach, what will change, the rejected alternatives and the risks in the
   section `## Plan`, and commits it on the default branch, or on the item's own when it needs a
   [pull request](#pull-requests).
2. It asks the user with [`question open --work`](commands.md#question-open) and waits. A change that the user wants goes
   into the plan, and the agent asks again.
3. Once the user approves the plan, the agent sets `plan: approved (user, 2026-12-31)` in the front matter on the
   same branch and builds.

[`work review`](commands.md#work-review) and [`work close`](commands.md#work-close) refuse the item with
`work-plan-unapproved` until the work file on that branch has the approval and a plan. The kit does not refuse edits
before that, because it cannot see them. A `cancelled` or `superseded` item closes without a plan. The reviewer checks the
change against an approved plan.

A small deviation from the plan is a [decision](#decision-lines). Another approach needs a new approval: set
`plan: required`, change the plan and ask again. In an item that needs no plan, a Plan section is free text, and nothing waits for it.

## Reviews

Use `work new --review` or set `review: required` on an open item. Setting `"required": true` in the project's
[`review`](configuration.md#review) applies to all open items, including those without the field.

[`work close`](commands.md#work-close) returns `review-required` for a `done` item unless a passing
[`work review`](commands.md#work-review) covers the change or the operator uses `--unreviewed REASON`.
Cancelled and superseded items need no review.

## Pull requests

Use `work new --pr` or set `pr: required` on an open item. Setting `"pr": { "required": true }` in
[`coordination-kit.json`](configuration.md#projects-and-roles) applies to all open items, including those
without the field. You need a remote on github.com and an authenticated `gh`.

Keep all commits on branch `WORK_ID` until a person merges the pull request.

1. [`work new`](commands.md#work-new) creates the branch and worktree. Commit the work file there.
2. The agent runs the commands printed by [`work take`](commands.md#work-take) to push the branch
   and open a draft with just the work file. The kit itself writes nothing to GitHub.
3. Discuss the scope and any plan in the draft before coding. Complete the work and any required
   `work review` on that branch. Push after each commit.
4. Commit `status: done`, push and mark the draft ready for review. Until the merge, the kit treats
   that status as `approved`. The branch's `supersedes` has no effect yet.
5. A person reviews and merges on GitHub with a merge commit, squash or rebase. The kit never merges.
6. Pull the default branch and run [`work close`](commands.md#work-close). You can do this immediately
   after the merge. The kit checks GitHub's pull request data against local Git history.

**Which branch counts?** Other clones see the item after `git fetch`. If one branch contains the other,
the kit reads the newer one. If they diverge, it prefers the local branch. When the local branch is
behind, `work take` prints the command to update it and `work review` refuses to proceed.

If the default branch already has an open work file, the kit uses the item's branch once it changes
that file. Write the plan there. A closed status on the default branch takes precedence.

**Cancelling before merge.** If the item exists only on its own branch, commit `status: cancelled`
there, push, run `work close` and close the pull request on GitHub. The store keeps the record.
Delete the branch yourself. If the default branch already has the file, merge the cancellation first.

- The author of a change can also change its scope and plan on the branch. Look at the work file in the pull request before the
  merge. `work review` shows the reviewer what changed in it.
- Two clones can choose the same ID before either pushes. The second push then fails, and that item needs a new ID.
- A pull request from a fork does not count.

## Verification

For new implementation work, write the Verification section immediately above Outcome before
building. Name the check or scenario, expected result, and evidence to record. Include failure
and retry cases where relevant. Match the plan to the change. For a docs-only item, checking the
changed links or validating the affected command example can be enough.

Record what actually passed on the exact revision and identify any failed, skipped or pending
checks in Outcome. Link to the relevant check and delivery records. Existing finished items keep
their original record.

For example, a work item that validates input might record the following.

```markdown
## Scope

Reject blank names and save valid names.

## References

- Related: [ck-0001](ck-0001.md)
- Supersedes: [ck-0047](ck-0047.md)

## Verification

Run the focused input checks. Expect a validation error and no write for a blank name.
Retry with a valid name and expect it to be saved. Record the test report for the tested commit.

## Outcome

The blank-name and valid-retry cases passed on commit `0123456789abcdef0123456789abcdef01234567`.
Evidence is recorded at `ci:run-42/input-checks`.
```

## Worktrees and branches

A worker builds an item in a worktree at `.worktrees/<work-id>` in its checkout's root, on a
branch `<work-id>` from the default branch, such as `.worktrees/ops-0001` on branch `ops-0001`
for `ops:ops-0001`. To keep them untracked, ignore them; see [state](configuration.md#state).
Projects may use any other branch.

## Journal branch

[`work sync`](../guides/operations.md#share-work-through-git) shares the work metadata of a project
that sets [`workSync`](configuration.md#projects-and-roles) on a journal branch of its checkout's
remote: `coordination-kit-work` for a project at the checkout root, or `coordination-kit-work-<project>`
for a project in a subdirectory. Projects that share a checkout keep
separate journals. The remote is the checkout's only Git remote; see
[remote and default branch](configuration.md#remote-and-default-branch).

Each item is one file, `WORK_ID.json`, with its `entries`. An entry has `at`, `kind`, `crew` (the role), `data` and, since
the version that records them, `author`: the name and email of the person, or one of them. Entries without an author stay
valid. Everyone who can read the repository can read the names and emails, as with commits.

The reasons for its rules are in the [summary of work sync](https://github.com/andornaut/coordination-kit/blob/main/docs/summaries/work-sync.md).

## Close on release

Run [`work close`](commands.md#work-close) for `done`, `superseded` and `cancelled` items.
For `done`, the default branch must contain the completed work file. If there's a remote, its default
branch must include the released commit. The command checks CI and any required [review](#reviews)
or [pull request](#pull-requests).

## Summaries

`docs/summaries/` states what holds now of the work whose files were deleted. Read the summaries first, then the remaining work files. If records disagree, the one that closed later
takes precedence. Open items describe planned work. Follow [`summary start`](commands.md#summary-start) to
write summaries. [`summary close`](commands.md#summary-close) deletes the files they cover.

Each summary covers one topic, which its title names, and its file name is that title in lowercase
with dashes. Its front matter has `title` and `read-when` (what a reader is about to change). Its
sections are Current state, Decisions and Limits, without empty ones. A decision or limit names the
work ID that made it, or links its source.

`docs/summaries/README.md` is the index, which the two commands write. It links every summary, and its
front matter has one field,
`covers`: the IDs of the summarized work, such as `ck-0001 to ck-0040, ck-0042`. These IDs stay
taken: [`work new`](commands.md#work-new) refuses them with `work-exists`, and `related` and
`supersedes` may name them. The deleted files stay in the Git history.

A summary belongs to no role: whoever changes a rule updates the summary that states it.

From 80% of a [size limit](configuration.md#projects-and-roles), `summary start`, `summary close` and
[`check`](commands.md#check) warn: `summary-near-limit` for one file and `summaries-near-limit` for
all of them. The agent then asks the user whether to raise the limit, before it has to drop rules that hold.

## check

```sh
coordination-kit check
coordination-kit check dashboard
```

[`check`](commands.md#check) applies these rules to each project's work files; its output, exit
status and its other problems are described there. The project's work items are `docs/work/*.md`
other than `docs/work/README.md`. Other files, such as a hand-written index under
`docs/work/index/` or a design page, are ordinary documentation.

| Code                                              | Rule                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `front-matter-missing`, `front-matter-invalid`    | The file opens with a `---` block of `key: value` lines; a list is `[a, b]`, and `status` is not quoted.                                                                                                                                                                                                                                        |
| `field-missing`, `field-invalid`, `field-unknown` | `id`, `title` and `status` are present and non-empty; `approved` (non-empty when present), `plan` (one of its two forms, and with a Plan section that has text once approved), `review` and `pr` (`required`), `related`, `supersedes` (one ID or a list), and `role` (a role of the project) are optional; any other field is `field-unknown`. |
| `decision-invalid`                                | Every bullet of a Decisions section that starts with `- D` and a digit is a [decision line](#decision-lines) with a calendar date, a unique `D<n>` and a local `supersedes` target that exists.                                                                                                                                                 |
| `status-invalid`                                  | `status` is `proposed`, `approved`, `done`, `cancelled` or `superseded`.                                                                                                                                                                                                                                                                        |
| `id-invalid`, `id-mismatch`, `id-duplicate`       | `id` is a prefix and a zero-padded sequence (`ck-0001`), equals the file name and is unique.                                                                                                                                                                                                                                                    |
| `supersedes-missing`                              | Every `supersedes` target is an existing work item or one the summaries cover.                                                                                                                                                                                                                                                                  |
| `home-path`, `session-uuid`, `host-name`          | No work file, summary or the convention document contains a home-directory absolute path, a UUID or this machine's host name as a whole word.                                                                                                                                                                                                   |
| `summary-invalid`                                 | A [summary](#summaries) has the front matter, file name and sections described above, each bullet of Decisions and Limits cites a work ID or a link, and its relative links resolve.                                                                                                                                                            |
| `summary-index-invalid`                           | The index of the summaries has a valid `covers`.                                                                                                                                                                                                                                                                                                |
| `summary-unlisted`                                | The index links every summary, unless covered work files still exist, and `docs/README.md`, if there is one, links the index.                                                                                                                                                                                                                   |
| `summary-too-large`, `summaries-too-large`        | The summaries are within the project's [size limits](configuration.md#projects-and-roles).                                                                                                                                                                                                                                                      |
| `work-files-missing`                              | `docs/work/` exists, unless the [summaries](#summaries) cover any work.                                                                                                                                                                                                                                                                         |

A problem never echoes the matched path or UUID.

## Decision lines

A decision is one bullet in the work file's Decisions section:

```markdown
- D2 (user, 2026-11-18; answers q-coordination-kit-14; supersedes D1): Short decision text.
```

`D<n>` numbers the item's decisions. The parenthesis names who decided (`user` or an
address) and the date, then optionally the question it answers and the decision it supersedes,
in that order: `D1` within the item, or `ck-0006/D1` in another. Other bullets in the section are
prose. `check` validates these lines, and
[`question answer`](commands.md#question-answer) prints the line for an answer.
