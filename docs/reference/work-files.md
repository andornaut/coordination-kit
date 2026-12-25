# Work files

A work file records one request, its approved scope, decisions and outcome in Git. Each app keeps
its work files in `<app path>/docs/work/<id>.md` on its checkout's
[default branch](configuration.md#remote-and-default-branch). Live progress (start, blocks, ready
and finish) is recorded in the coordination store with the `work` verbs
([work records](store.md#work-records)). [`check`](#check) validates the files. See the
[work-file convention](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md)
this repository follows.

An item is described by its work file on the default branch, which
[`work new`](commands.md#work-new) writes ([standalone walkthrough](../guides/standalone.md#start-and-build)).

## New items

`work new` writes a work file with this front matter:

- `id`, `title` and `status: proposed`, or `status: approved` with `approved: REF` given by
  `--approved REF`.
- `crew`: the item's crew, in an app with several crews.
- `ai-review`: `--ai-review`, when given.

The sections are Scope (`--scope`), Decisions (`None yet.`), References (`None yet.`),
Verification and Outcome. The file passes [`check`](#check) as written, and it is the only file
`work new` writes. Commit it to the default branch; until then the item does not exist for the
other `work` verbs. Approve a `proposed` item by setting
`status: approved` and `approved` on the default branch, or take it with
[work take](commands.md#work-take): a take approves the item, and the file's status changes with
the work. A taken proposed item's `supersedes` counts as an approved one's does.

## Work references

A work reference is `APP:WORK_ID`, such as `dashboard:dash-0001`, wherever a command names an
item: `work` verbs, `--parent` and `--work`. Every one of them also accepts a bare
ID, which resolves to the app whose directory holds the working directory, else to the only
configured app. A bare ID outside every app, with several apps, is
`work-app-required`. A reference to an unconfigured app is `app-unknown`.

A work ID is a lowercase prefix, a dash and a zero-padded sequence of at least four digits, such
as `ck-0001`. The prefix need not match the app ID.

## Work-item structure

Work files have Scope, Decisions, References, Verification and Outcome sections, the sections
`work new` writes. Scope describes the required behaviour. Decisions state what was decided and
why, in the [decision-line format](#decision-lines). Front matter identifies the item. In
References, link to related or superseded records and any other documents using paths relative
to the work file. Keep related and superseded IDs in front matter for tools that read them.

| Front matter | Content                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `id`         | The work ID, such as `ck-0001`; equal to the file name.                                                      |
| `title`      | A short imperative title.                                                                                    |
| `status`     | `proposed` or `approved` (both open), `done`, `declined`, `cancelled` or `superseded`.                       |
| `approved`   | Optional. A short approval reference, such as `user, 2026-11-18`; non-empty when present.                    |
| `related`    | A list of related work IDs.                                                                                  |
| `supersedes` | The ID, or a list of IDs, of the items this one replaces; omitted otherwise.                                 |
| `crew`       | The owning crew as `APP/CREW`, such as `dashboard/builder`, or `APP` for the app's default crew; optional.   |
| `ai-review`  | `required` or `off` overrides the [project AI review default](../guides/ai-review.md#decide-when-to-review). |

Without `crew`, or with `crew: APP`, the item belongs to the app's default crew, which is the only
crew of a single-crew app. `check`, `work take`, `work show`, `work list` and
`work new --crew` resolve the address the same way; a bare crew name such as `builder` names no
crew. An item whose crew resolves to none is refused with `owner-unresolved`, and `check`
reports a `crew` that names no crew of the app as `field-invalid`.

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

[`work sync`](../guides/standalone.md#share-work-through-git) shares the work metadata of an app
that sets [`workSync`](configuration.md#apps-and-crews) on a journal branch of its checkout's
remote: `coordination-kit-work` for an app at the checkout root, or `coordination-kit-work-<app>`
for an app in a subdirectory. Apps that share a checkout keep
separate journals. The remote is the checkout's only Git remote; see
[remote and default branch](configuration.md#remote-and-default-branch).

## Close on release

An item is done once it is released: its work file says `done` on the default branch, that commit is
on the remote's default branch, and every CI run on it passed; when it has no runs or cancelled
ones, the first later commit with a complete result decides. Its owner closes it, and a `superseded`
or `cancelled` item, with [work close](commands.md#work-close).

## Summaries

`docs/summaries/` states what holds now of the work whose files were deleted. An agent that learns
the project reads the summaries first, then the remaining work files. One that closed later wins where
they differ, and one that is not closed is planned work. An agent writes them as [`summary start`](commands.md#summary-start) tells it, and
[`summary close`](commands.md#summary-close) deletes the work files they cover.

Each summary covers one topic, which its title names, and its file name is that title in lowercase
with dashes. Its front matter has `title` and `read-when` (what a reader is about to change). Its
sections are Current state, Decisions and Limits, without empty ones. A decision or limit names the
work ID that made it, or links its source.

`docs/summaries/README.md` is the index, which the two commands write. It links every summary, and its
front matter has one field,
`covers`: the IDs of the summarized work, such as `ck-0001 to ck-0040, ck-0042`. These IDs stay
taken: [`work new`](commands.md#work-new) refuses them with `work-exists`, and `related` and
`supersedes` may name them. The deleted files stay in the Git history.

A summary belongs to no crew: whoever changes a rule updates the summary that states it.

From 80% of a [size limit](configuration.md#apps-and-crews), `summary start`, `summary close` and
[`check`](commands.md#check) warn: `summary-near-limit` for one file and `summaries-near-limit` for
all of them. The agent then asks the user whether to raise the limit, before it has to drop rules that hold.

## check

```sh
coordination-kit check
coordination-kit check dashboard
```

[`check`](commands.md#check) applies these rules to each app's work files; its output, exit
status and its other problems are described there. The app's work items are `docs/work/*.md`
other than `docs/work/README.md`. Other files, such as a hand-written index under
`docs/work/index/` or a design page, are ordinary documentation.

| Code                                              | Rule                                                                                                                                                                                                                                    |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `front-matter-missing`, `front-matter-invalid`    | The file opens with a `---` block of `key: value` lines; a list is `[a, b]`, and `status` is not quoted.                                                                                                                                |
| `field-missing`, `field-invalid`, `field-unknown` | `id`, `title` and `status` are present and non-empty; `approved` (non-empty when present), `related`, `supersedes` (one ID or a list), `crew` (an address of the app) and `ai-review` are optional; any other field is `field-unknown`. |
| `decision-invalid`                                | Every bullet of a Decisions section that starts with `- D` and a digit is a [decision line](#decision-lines) with a calendar date, a unique `D<n>` and a local `supersedes` target that exists.                                         |
| `status-invalid`                                  | `status` is `proposed`, `approved`, `done`, `declined`, `cancelled` or `superseded`.                                                                                                                                                    |
| `id-invalid`, `id-mismatch`, `id-duplicate`       | `id` is a prefix and a zero-padded sequence (`ck-0001`), equals the file name and is unique.                                                                                                                                            |
| `supersedes-missing`                              | Every `supersedes` target is an existing work item or one the summaries cover.                                                                                                                                                          |
| `home-path`, `session-uuid`, `host-name`          | No work file, summary or the convention document contains a home-directory absolute path, a UUID or this machine's host name as a whole word.                                                                                           |
| `summary-invalid`                                 | A [summary](#summaries) has the front matter, file name and sections described above, each bullet of Decisions and Limits cites a work ID or a link, and its relative links resolve.                                                    |
| `summary-index-invalid`                           | The index of the summaries has a valid `covers`.                                                                                                                                                                                        |
| `summary-unlisted`                                | The index links every summary, unless covered work files still exist, and `docs/README.md`, if there is one, links the index.                                                                                                           |
| `summary-too-large`, `summaries-too-large`        | The summaries are within the app's [size limits](configuration.md#apps-and-crews).                                                                                                                                                      |
| `work-files-missing`                              | `docs/work/` exists, unless the [summaries](#summaries) cover any work.                                                                                                                                                                 |

A problem never echoes the matched path or UUID.

## Decision lines

A decision is one bullet in the work file's Decisions section:

```markdown
- D2 (user, 2026-11-18; answers q-coordination-kit-14; supersedes D1): Short decision text.
```

`D<n>` numbers the item's decisions. The parenthesis names who decided (`user` or a crew
address) and the date, then optionally the question it answers and the decision it supersedes,
in that order: `D1` within the item, or `ck-0006/D1` in another. Other bullets in the section are
prose. `check` validates these lines, and
[`question answer`](commands.md#question-answer) prints the line for an answer.
