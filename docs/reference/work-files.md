# Work files

A work file records one request, its approved scope, decisions and outcome in Git. Each app keeps
its work files in `<app path>/docs/work/<id>.md` and its design areas in
`<app path>/docs/design/<area>.md`, on its checkout's `main`. Live progress (start, blocks, stage
commits and finish) is recorded in the coordination store with the `work` verbs
([store](store.md)). [`check`](#check) validates the files and their indexes. See the
[work-file convention](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md)
this repository follows.

An item is either described by its work file on the default branch, or proposed in the store with
[`work propose`](commands.md#work-propose) and given a work file later with `work file --write`
([standalone walkthrough](../guides/standalone.md#start-and-build)). Both kinds use the same
[structure](#work-item-structure). A proposal keeps its kind while it has a recorded candidate,
so it stays proposed after its candidate merges. Any other proposal whose work file on the default
branch has front matter with its `id` becomes a work-file item: the file is authoritative and the
work-file verbs apply. Each `work` verb accepts the kinds it applies to and refuses the other with
`work-verb-unsupported` ([work protocol](../design/work-protocol.md#one-kind-per-item)).

## Proposed items

`work file --write` writes a started proposal's work file with this front matter:

- `id`, `title` and `status: approved`.
- `approved`: `user` and the date of a recorded user approval, else the role that started the
  proposal and the start date, such as `ops, 2026-12-17`.
- `design`: `--design AREA`, else the area named like the owner's role: `ROLE` of `APP/ROLE`, or
  the app ID for a single-role app.
- `owner`: the proposal's owner, in an app with several roles.
- `ai-review`: the proposal's override, when it has one.

The sections are Scope (the proposal's scope), Decisions (`None yet.`), References (the design
page and any dependencies), Verification and Outcome. The same command adds the item's row to its
area's work index: `docs/work/index/<area>.md` when it exists, else the index table of
`docs/design/<area>.md`. Without either table it creates `docs/work/index/<area>.md` when
`docs/work/index/` exists, else appends a `Work items` table to the design page, creating the
page when it is missing. The file and its row pass [`check`](#check) as written.

`work ready` reads the work file at the candidate head. Edit it like any work file. The file must
pass `check`'s rules for a single file (`project-work-file-invalid`, with the finding codes as
its reason), its status must be `approved` or `done`, and its owner must resolve to the
proposal's owner (`project-work-file-mismatch`). A generated work file without front matter stays
readable, and a candidate recorded for it merges and verifies unchanged. To record a new
candidate, replace the file with the output of `work file ID`, keeping its Verification and
Outcome, add the index row and commit.

## Work references

A work reference is `APP:WORK_ID`, such as `dashboard:dash-0001`, wherever a command names an
item: `work` verbs, `--depends-on`, `--parent`, `--dependency`, `--replacement`, `--work`, hold
targets and `msg transfer --to work:...`. Every one of them also accepts a bare ID, which resolves
to the app whose directory holds the working directory, else to the only configured app, except a
hold target, where a bare slug is an address. A bare ID outside every app, with several apps, is
`work-app-required`. A reference to an unconfigured app is `app-unknown`.

A work ID is a lowercase prefix, a dash and a zero-padded sequence of at least four digits, such
as `ck-0001`. The prefix need not match the app ID.

## Work-item structure

Indexed work files have Scope, Decisions, References, Verification and Outcome sections, the
sections `work file --write` writes. Scope describes the required behaviour. Decisions state what was decided and why, in
the [decision-line format](#decision-lines). Front matter identifies and indexes the item. In
References, link to the design page and any related or superseded records using paths relative
to the work file. Keep their IDs in front matter for tools that read the index.

| Front matter | Content                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | The work ID, such as `ck-0001`; equal to the file name.                                                                                                  |
| `title`      | A short imperative title.                                                                                                                                |
| `status`     | `proposed` or `approved` (both open), `done`, `declined`, `cancelled` or `superseded`.                                                                   |
| `approved`   | Optional. A short approval reference, such as `user, 2026-11-18`; non-empty when present.                                                                |
| `design`     | The design area in `docs/design/`.                                                                                                                       |
| `related`    | A list of related work IDs.                                                                                                                              |
| `supersedes` | The ID of the item this one replaces; omitted otherwise.                                                                                                 |
| `owner`      | The owning role as `APP/ROLE`, such as `dashboard/builder` (or `APP` for a single-role app), when the app's roles leave it ambiguous; omitted otherwise. |
| `ai-review`  | `required` or `off` overrides the [project AI review default](../guides/ai-review.md#decide-when-to-review).                                             |
| `shipment`   | The approved boundary: `source` for verified publication of source, `release` for a release or `deployment` for a deployment.                            |

Without `owner`, the item belongs to the app's only role, else to the role named like its
`design` area. `check`, `work start`, `work show`, `work list` and
`work propose --owner` resolve the address the same way; a bare role name such as `builder` names no
role. An item whose owner resolves to no role is refused with `owner-unresolved`, and `check`
reports an `owner` that names no role of the app as `field-invalid`.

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

- Design: [Coordination](../design/coordination.md)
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

`work file --write` creates an item's worker worktree at `.worktrees/<work-id>` in its checkout's
root, on a new branch `<work-id>` from the default branch, and writes the work file at the app's
path inside it. For example, `ops:ops-0001` gets `.worktrees/ops-0001` on branch `ops-0001`.
To keep these worker worktrees untracked, add `.worktrees/` to the checkout's `.gitignore`; see
[role directories](configuration.md#role-directories). Work-file items use any branch the project
chooses.

## Journal branch

[`work sync`](../guides/standalone.md#share-work-through-git) shares an app's work metadata on a
journal branch of its checkout's remote: `coordination-kit-work` for an app at the checkout root,
or `coordination-kit-work-<app>` for an app in a subdirectory. Apps that share a checkout keep
separate journals. The remote is the checkout's only Git remote; see
[remote and default branch](configuration.md#remote-and-default-branch).

## Forge

`work pr`, `work merge` and the [CI](configuration.md#ci) wait of `work merge` and `work verify`
reach the forge named by the remote's URL: GitHub on `github.com` through `gh`, otherwise GitLab,
including a self-managed host, through `glab`. The URL also names the project, with GitLab
subgroups kept. A remote URL that names no forge project has no CI to wait for, and PR steps
refuse it with `project-forge-unconfigured`. Configure only the GitHub merge method of the PR
[review](configuration.md#review) stage.

## Close on shipment

The owner closes a work-file item (`proposed`, `approved`, `done` or `superseded`) with one
`work verify APP:WORK_ID` after integration and its CI or shipment. The recorded
finish supplies the done status in `status`.

1. The merge is the item's last recorded `merged` commit, else the commit on the default branch
   that set `status: done`. Record it with `work commit APP:WORK_ID SHA --stage merged` when
   neither exists (`work-merge-unobserved`). It must be on the checkout's local default branch,
   its [default branch](configuration.md#remote-and-default-branch) (`work-merge-not-on-main`).
2. Every CI run the forge reports on that commit must pass; `work verify` waits for runs still
   running. Otherwise the item stays open, and `work verify` reports the runs under `ci` and exits 1.
3. `work verify` records the merge as `merged` and `verified` evidence when missing. An item
   that declares `shipment` also needs that shipment: `source` needs the merge on the remote's
   default branch, `release` a release tag (`vMAJOR.MINOR.PATCH`) or `published` evidence, and
   `deployment` `deployed` evidence, each covering the merge. Record an exact published or deployed
   revision with `work commit APP:WORK_ID SHA --stage published` or `--stage deployed`.
   Missing shipment evidence refuses with `work-shipment-unverified`; add it and retry.

A `superseded` item needs a successor on the default branch that names it in `supersedes`
(`successor-missing`). Close an item whose work file says `cancelled` with `work cancel`.
Separate adoption and acceptance work can continue after the item closes.

## check

```sh
coordination-kit check
coordination-kit check dashboard
```

`check [APP]` validates every configured app, or one. For each app it checks the work files and
design index tables in the working tree, and the local links of its documentation at `HEAD`
([project documentation](../guides/project-documentation.md#audit-a-requirement)). The app's
work items are `docs/work/*.md` other than `docs/work/README.md`. An area's work index can live
in `docs/design/<area>.md` or `docs/work/index/<area>.md`. Both use the header `ID | Title | Link`.
In either location, a row links its work file relative to the index file or uses the blob URL on
`main`, `https://github.com/OWNER/REPO/blob/main/docs/work/<id>.md`, where `OWNER/REPO` comes from
the `repository` field of the app's `package.json`. A URL of another location does not resolve.

| Code                                                                | Rule                                                                                                                                                                                                                       |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unindexed`, `index-duplicate`, `index-area-mismatch`               | Every work file is indexed exactly once, in the table of its `design` area.                                                                                                                                                |
| `index-link-unresolved`, `index-id-mismatch`                        | Every indexed link resolves within the checkout, and the row's ID is the linked item's `id`.                                                                                                                               |
| `front-matter-missing`, `front-matter-invalid`                      | The file opens with a `---` block of `key: value` lines; a list is `[a, b]`.                                                                                                                                               |
| `field-missing`, `field-invalid`, `field-unknown`                   | `id`, `title`, `status` and `design` are present and non-empty; `approved` (non-empty when present), `related`, `supersedes` (one ID or a list), `owner` (an address of the app), `ai-review` and `shipment` are optional. |
| `decision-invalid`                                                  | Every bullet of a Decisions section that starts with `- D` and a digit is a [decision line](#decision-lines) with a calendar date, a unique `D<n>` and a local `supersedes` target that exists.                            |
| `status-invalid`                                                    | `status` is `proposed`, `approved`, `done`, `declined`, `cancelled` or `superseded`.                                                                                                                                       |
| `id-invalid`, `id-mismatch`, `id-duplicate`                         | `id` is a prefix and a zero-padded sequence (`ck-0001`), equals the file name and is unique.                                                                                                                               |
| `design-unknown`                                                    | `design` names an existing `docs/design/<area>.md`.                                                                                                                                                                        |
| `supersedes-missing`                                                | Every `supersedes` target is an existing work item.                                                                                                                                                                        |
| `home-path`, `session-uuid`, `host-name`                            | No work file, design file or the convention document contains a home-directory absolute path, a UUID or this machine's host name as a whole word.                                                                          |
| `app-root-conflict`                                                 | An app other than the root has no `coordination-kit.json` of its own, in its directory or at the top of its checkout.                                                                                                      |
| `instructions-missing`, `instructions-name-conflict`                | Each role an app declares in `roles` has its own `<role>.md` in its instructions root, which is not an app's instructions; see [instructions](configuration.md#instructions).                                              |
| `remote-missing`, `remote-ambiguous`, `branch-unresolved`           | The app checkout has exactly one Git remote, and its HEAD ref names the default branch; see [remote and default branch](configuration.md#remote-and-default-branch).                                                       |
| `work-dir-missing`                                                  | `docs/work/` exists.                                                                                                                                                                                                       |
| `broken-link`, `broken-anchor`, `broken-work-ref`, `duplicate-rule` | Local links, anchors and work references in the documentation resolve, and each rule anchor is defined once. Links in finished work files are not checked.                                                                 |
| `app-unavailable`, `docs-unavailable`                               | The app's checkout or its committed documentation could not be read.                                                                                                                                                       |

Stdout is one JSON object, `{"schema": 1, "ok", "apps", "notes"}`. Each app entry has `app`,
`path`, `ok`, `revision` (the `HEAD` the documentation was read at), `dirty` (tracked files differ
from it), `workItems`, `designAreas`, `findings`, the marked `rules` to verify and the shortening
`candidates` ([plan compaction](../guides/project-documentation.md#plan-compaction)). Each finding
has its `path`, optional `line`, `code` and `message`. A finding never echoes the matched path or
UUID. `notes` lists each deprecated configuration key, and each AI reviewer with a string-form
`model`, with its `path`, JSON `pointer`,
`code` `config-deprecated` and `message`; a note does not fail the check. The command exits 0 with
no findings, else 1 after the report, and exits 2 on a usage error.

## Decision lines

A decision is one bullet in the work file's Decisions section:

```markdown
- D2 (user, 2026-11-18; answers q-coordination-kit-14; supersedes D1): Short decision text.
```

`D<n>` numbers the item's decisions. The parenthesis names who decided (`user` or a role
address) and the date, then optionally the question it answers and the decision it supersedes,
in that order: `D1` within the item, or `ck-0006/D1` in another. Other bullets in the section are
prose. The decision graph ([`graph show`](commands.md#graph-show)) reads these lines from each
app's `main`.
