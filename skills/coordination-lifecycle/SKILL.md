---
name: coordination-lifecycle
description: Handle durable inbox wakes and start or resume implementation from an ordinary-language request in a Coordination Kit project or shared workspace. Resolve the recorded work and owner, then follow approved work through review, integration, exact-commit checks, and any applicable delivery.
---

# Coordination lifecycle

Use the project's pinned Coordination Kit CLI. Run commands from the primary checkout or pass
its path with `--root`; `COORDINATION_KIT_ROOT` sets the same root. A plain shell acts as the
operator. A session, its Claude subagents and its Codex child threads act as the role `role join`
bound it to. Work refs are `APP:WORK_ID`; a bare ID names the app at the working directory, or the
only app.

## Handle an inbox wake

Collect the durable originals with `coordination-kit msg inbox` from the recipient's bound
session. One notice can cover several originals. Collection records delivery only. Use
`msg show ID` to reread one original without recording anything.

Read each original and check its linked work, questions and holds. Act now on requests
already within your authority. Prompt the user only if an action requires their decision.
Keep existing questions and holds in force and continue independent work. A wake supplies
no new authority.

After verifying handling or supersession, record `msg close ID` against the exact original
with evidence, or `msg close ID --continue KIND:ID` to its canonical home. Until then the
original stays open and each inbox read prints it again.

Record a prompt you present with `question open` and the user's explicit answer with
`question answer`, which writes the decision into the linked work item; repeating it retries
that write. Pause a role (`APP/ROLE`), every role of an app (`APP`) or a work item (`APP:WORK_ID`)
with `hold set [HOLD_ID] TARGET --reason TEXT` and lift your own hold with `hold release HOLD_ID`.

## Resolve the work

Search the user's description or supplied exact ID with `work list "description"`. It reports
`match`, `ambiguous`, `no-match` or `unavailable` with each item's app, kind, owner and
milestone. Use `work show WORK` for exact detail, `work list` for the open items and
`status [ADDRESS]` for an app or role's pending questions, unread messages and holds. Read `question list --state pending` and `hold list --state active` before starting
or resuming.

For a `match`, confirm the exact ID, app, kind, owner, approved scope, and current stage. If
`ambiguous`, narrow by existing scope and owner evidence. Ask the user when the remaining
candidates would change the work or when required approval is missing. An `unavailable` read
leaves the record unknown. On a confirmed `no-match`, record a proposal with `work propose` if
the request calls for new work.

On resume, inspect and reuse the branch and worktree already associated with the item. Preserve
uncommitted changes and unpushed commits. Check the project's authorized push owner and procedure
before publishing a candidate or integrated commit. When another owner pushes, hand off the exact
revision and keep following it through verification.

Follow the [work-file format](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/work-files.md#work-item-structure)
when planning verification and recording evidence. Run `check` before committing work-file or
documentation changes.

When creating or consuming a temporary artifact, link it to the existing work item. Follow
[Clean up temporary artifacts](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/operations.md#clean-up-temporary-artifacts)
in the pinned package's `docs/guides/operations.md`.

Read the optional `review` array in `coordination-kit.json`. Missing or empty
means review is off. Each stage appears at most once, AI before PR. The AI
stage reviews every item when `runByDefault` is true and only opted-in items
when it is false. A per-item `required` or `off` overrides that default for AI
alone. A required item needs configured
reviewers. Follow the [AI review criteria](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/ai-review.md#decide-when-to-review)
for discretionary reviews. Batch low-risk iterations. Review the exact
candidate after checks pass and before ready. Repeat required review after
changing the commit.

## Proposed items

1. Use `work propose WORK` with `--ai-review required` or `--ai-review off` when
   overriding the project default. The owner runs `work start WORK` after
   prerequisites land; starting a proposed item is its approval. Resume
   existing work from its recorded stage.
2. Use `work file WORK --write` and commit the work file and its index row with
   the change. Run checks, then `work ai-review WORK --head SHA` when required. Use the
   same base and head for
   `work ready WORK --branch BRANCH --head SHA --summary TEXT --evidence TEXT`.
3. For a PR stage, publish the candidate when authorized. Run `work pr WORK`,
   or `work pr WORK --number N` for an existing PR or MR. The forge comes from
   the remote URL and controls approvals and merge. Follow the forge merge or
   use `work merge WORK` when authorized. Without a PR stage, an authorized
   `work merge WORK` pushes the exact candidate by fast-forward once its CI passes.
4. Run `work verify WORK` after merge. It observes the merge on the default branch and waits for
   every CI run on it, then records the item `landed`. Follow applicable delivery.

## Work-file items

Read the app's review configuration and the approved work file on its local default branch.
Apply the file's `ai-review` override when present. The owner runs `work start WORK`, records
stage commits with `work commit WORK SHA`, and records a blocker with
`work block WORK --reason TEXT` until `work unblock WORK`. From the app's checkout, run `work ai-review WORK` on the candidate
before `work ready WORK` when required.

After integration, mark the work file done, superseded or cancelled on the default branch. Close
a done or superseded item with `work verify WORK`, which observes its merge on the default branch
and its CI, and a cancelled one with `work cancel WORK`. Record delivery with
`work commit WORK SHA --stage deployed` (or `published` for a release). Use the project's
review and delivery paths with their assigned owners. Track the exact integrated commit through
its required CI and applicable delivery, and follow up with the responsible owner when a gate
is pending or fails.
