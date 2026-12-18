# Review work with AI agents

AI review is an opt-in ready check for work items.
Run it when the work is feature complete and the candidate checks pass. The
reviewers inspect the candidate. The implementing agent owns fixes.

## Decide when to review

Review feature-complete work that adds a capability, changes a workflow, or
affects shared contracts, persisted data, or delivery. Judge the whole
candidate, including follow-ups. A small diff can still change a consequential
behaviour.

When review is discretionary, skip a separate AI review for narrow, low-risk
follow-ups. Examples include copy edits, help text corrections, and
small refinements covered by focused checks. Batch routine iterations into the
feature's review when it is still open.

Work items inherit the project default. Set `--ai-review required` or
`--ai-review off` on `work propose` for a proposed item. For an item described by
its work file, set `ai-review: required` or `ai-review: off` in the work file on
the app's default branch. A required review uses the project's reviewer configuration. These
overrides affect AI review only. Follow the project's separate delivery and PR
rules.

## Configure a review

Edit the top-level [`review`](../reference/configuration.md#review) array in
`coordination-kit.json`. Omit it or use `[]` to disable review. Each stage can
appear once. AI runs before ready. A [PR stage](standalone.md#review-and-merge)
can follow AI, or stand alone, for items proposed with `work propose`; its optional
`mergeMethod` sets GitHub's merge method for the pull request.

This example shows the review field to add to the existing configuration.
Set `runByDefault` to `true` to review work by default or `false` to opt in per
item. Set `blockOnFail` to `true` to block READY if findings remain after the
last round or `false` to record the findings and allow READY. Both are required
booleans. Set `maxRounds` from one to five and list one to eight reviewers.

```json
{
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
        },
        {
          "name": "security",
          "model": { "claude": "opus" },
          "skill": "skills/security-review/SKILL.md"
        },
        {
          "name": "tests",
          "model": { "codex": "gpt-6.3-astra" },
          "skill": "skills/test-review/SKILL.md"
        }
      ]
    }
  ]
}
```

### Choose reviewers per harness

A reviewer's `model` names a model for `codex`, `claude` or both, and the reviewer runs only in
sessions of a harness it names. The review's harness is the caller's session, else the owner's
effective harness. In the example, a review from a Claude session runs `correctness` and
`security` with `opus`, and one from a Codex session runs `correctness` and `tests` with
`gpt-6.3-astra`. When no reviewer names the review's harness, `work ai-review` and `work ready`
refuse with `ai-review-no-reviewer` instead of passing with no review. The result's `reviewers`
lists each reviewer that ran with its harness and model.

The review policy digest covers the reviewers that ran, with their model, skill content and, for
a `model` object, harness, so it is the same for every review from one harness. A result recorded
under one harness does not satisfy a review required under the other: run the review from the
session that runs `work ready`. Only a stage whose reviewers all use the string form has one
digest for both harnesses.

A `model` given as one name, such as `"model": "gpt-6.3-astra"`, is deprecated. Coordination Kit
20 runs it with Codex from either harness, and [`check`](../reference/commands.md#check)
lists it in `notes` as `config-deprecated`. Coordination Kit 21 will refuse it: replace it with
`{"codex": "gpt-6.3-astra"}` to run the reviewer only in Codex sessions, or add a `claude` model to
run it in both.

Review of a proposed item reads the configured remote-tracking branch. Review
of a work-file item reads the configuration, its skills and the item's work file
(`<app path>/docs/work/<id>.md`) on the app checkout's local default branch.

Use the same `global:coordination-work-review` reference throughout related
projects that share a review standard. Install the packaged reviewer skill at
`~/.claude/skills/coordination-work-review/SKILL.md` on each review machine.
If Codex also needs to discover the skill interactively, symlink
`~/.codex/skills/coordination-work-review` to that Claude skill directory.
Coordination Kit reads the Claude file directly. Updating it invalidates
prior results under the old standard.

Projects that need their own standard can use a tracked skill path
such as `skills/work-review/SKILL.md` instead of a `global:` reference. Commit the
configuration and any tracked skill to the base branch before submitting a
candidate. Fetch the base branch if your project tracks it through a remote.
Add a reviewer with a distinct name and a different skill for an independent
adversarial pass.

Coordination Kit runs a fresh local reviewer process using the review's harness.
Use a rolling alias where the harness supports one. Here `opus` follows
Claude's default Opus version, and `gpt-6.3-astra` names the configured Codex
model explicitly. Reviewers run in sequence and receive the committed diff,
the item's scope and prior findings. Reports stay in the checkout's common
Git directory and are available from linked worktrees. Review results are
local to that clone.

Use the reviewer skill's maintenance mode to check and update explicit model
pins in the AI stage. A pin update changes the review policy digest.
Running a review leaves the candidate and the configured policy intact.

## Run and resolve a review

For an item described by its work file, commit the changes and run review from
the candidate checkout, which must belong to the item's app. It reviews that
checkout's `HEAD`. Use the [CLI helper](getting-started.md#define-the-cli-helper)
with the workspace or project root.

```sh
ck work ai-review dashboard:dash-0001
ck work ready dashboard:dash-0001
```

For a proposed item, pass the same commit to review and
[`work ready`](standalone.md#start-and-build), and its exact base if you supply one.

```sh
ck work ai-review ops-0001 --head "$head"
```

When `work ready` refuses with `ai-review-required`, it names the review command
to run. Run it from the same checkout.

Read the structured review result before continuing. `work ai-review` exits 0 for `off`,
`passed` and `advisory`, and 1 otherwise.

- `off` means no AI review ran. Check the item override and configured stages.
- `passed` permits ready for the reviewed commit. Existing review and delivery
  requirements still apply.
- `findings` means the implementer should fix the blocking findings, commit
  the fixes and run review again. Keep advisory feedback outside the gate.
- `provider-failure` means the reviewer did not return a valid report. The
  failed report's `reason` gives the cause, such as the end of the reviewer's
  stderr. Correct the provider issue and retry the same candidate. Valid reports from the
  other reviewers are reused.
- `needs-decision` means the round limit was reached with unresolved findings.
  Decide whether to revise the scope, change the review policy, or stop the work.
  Record that decision with the question workflow.
- `advisory` means `blockOnFail: false` allows ready at the
  round limit. The result still lists the unresolved findings. Provider failures
  always require a retry.

A review applies to the exact candidate commit. An amended or rebased commit
needs a fresh result even if a previous candidate passed.
