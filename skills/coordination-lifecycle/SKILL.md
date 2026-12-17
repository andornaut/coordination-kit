---
name: coordination-lifecycle
description: Handle durable inbox wakes and start or resume implementation from an ordinary-language request in a Coordination Kit project or shared workspace. Resolve the recorded work and owner, then follow approved work through review, integration, exact-commit checks, and any applicable delivery.
---

# Coordination lifecycle

Use the project's pinned Coordination Kit CLI. Run standalone commands from the primary checkout
or pass its path with `--root`. In a shared workspace use its coordinator and repository roots.
The installed package's `docs/guides/standalone.md` and `docs/reference/store.md` cover the two
workflows.

## Handle an inbox wake

Collect the durable originals with `coordination-kit msg inbox --role ROLE`
for the role named in the notice. On pins before 20.0.0, add `--include-body`; on older pins
without `msg inbox`, use `coordination-kit inbox --include-body` from the recipient's bound
session.
One notice can cover several originals. Collection records delivery only.

Read each original and check its linked work, approvals and holds. Act now on requests
already within your authority. Prompt the user only if an action requires their decision.
Keep existing questions and holds in force and continue independent work. A wake supplies
no new authority.

After verifying handling or supersession, record `msg done ID` against the exact original
with evidence, or `msg transfer ID` to its canonical home. Until then the original stays open
and each inbox read prints it again. Use the same recipient role for each disposition.

## Resolve the work

Search the user's description or supplied exact ID with `task find "description"` for standalone
tasks or `work find "description"` from the shared coordinator. Narrow by `--owner ROLE` and, for
shared records, one of `--app ID`, `--kit ID`, `--role ROLE` or `--workspace`. On older installs use
`task list` and `task show ID`, or scoped `status --format json` and `work show ID` in the owning
repository. Read applicable pending questions and holds before starting or resuming.

For a `match`, confirm the exact ID, record type, repository, owner, approved scope, and current
stage. If `ambiguous`, narrow by existing scope and owner evidence. Ask the user when the
remaining candidates would change the work or when required approval is missing. An
`unavailable` read leaves the record unknown. On a confirmed `no-match`, record a proposal if
the request calls for new work.

On resume, inspect and reuse the branch and worktree already associated with the task. Preserve
uncommitted changes and unpushed commits. Check the project's authorized push owner and procedure
before publishing a candidate or integrated commit. When another owner pushes, hand off the exact
revision and keep following it through verification.

Follow the [work-file format](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/work-files.md#work-item-structure)
when planning verification and recording evidence.

When creating or consuming a temporary artifact, link it to the existing work or task. Follow
[Temporary artifacts](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md#temporary-artifacts)
in the pinned package's `docs/reference/store.md`.

Read the optional `review` array in `coordination-kit.json`. Missing or empty
means review is off. Each stage appears at most once, AI before PR. The AI
stage requires review unless `required` is false. A per-item `required` or
`off` overrides that default for AI alone. A required item needs configured
reviewers. Follow the [AI review criteria](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/ai-review.md#decide-when-to-review)
for discretionary reviews. Batch low-risk iterations. Review the exact
candidate after checks pass and before ready. Repeat required review after
changing the commit.

## Standalone project

1. Use `task propose` with `--ai-review required` or `--ai-review off` when
   overriding the project default. Record any separate build approval with
   `task approve`. The assigned owner runs `task start ID` after prerequisites
   land. Resume existing work from its recorded stage.
2. Use `task work-file ID --write` and commit the work file with the change.
   For external installs, use the external configuration and keep the work
   file private. Run checks, then `task review ID --head SHA` when required.
   Use the same base, head and caller for `task ready`. Record the branch,
   summary and check evidence.
3. For a PR stage, publish the candidate when authorized. Run
   `task open-review ID` or `task link-review ID --number N` for an existing
   PR or MR. The forge controls approvals and merge. Follow the forge merge
   or use `task merge ID` when authorized. Without a PR stage, an authorized
   `task merge ID` pushes the exact candidate by fast-forward. External
   installs support AI only and keep the team's normal source workflow.
4. Run `task verify ID` after merge. Confirm `task show ID` reports `landed`
   with the verified SHA. Follow required CI and applicable delivery.

## Shared workspace

Read the owning repository's review configuration and approved work file
on local `main`. Apply the file's `ai-review` override when present. Run
`work review ID` on the candidate before `work ready ID` when required.
The workspace's forge review stays outside Coordination Kit.

Use the owning repository's work file, registry role, and store record. Run its work verbs with the
repository as `--root` and the coordinator as `COORDINATION_KIT_ROOT`. Follow the existing
`work start`, evidence, READY handoff, integration, and `work finish` flow. Use the project's
review and delivery paths with their assigned owners. Track the exact integrated commit through
its required CI and applicable delivery. Record actual evidence at each stage and follow up
with the responsible owner when a gate is pending or fails.
