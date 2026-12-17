# Review work with AI agents

AI review is an opt-in ready check for shared work items and standalone tasks.
Run it when the work is feature complete and the candidate checks pass. The
reviewers inspect the candidate. The implementing agent owns fixes.

## Decide when to review

Review feature-complete work that adds a capability, changes a workflow, or
affects shared contracts, persisted data, or delivery. Judge the whole
candidate, including follow-ups. A small diff can still change a consequential
behavior.

When review is discretionary, skip a separate AI review for narrow, low-risk
follow-ups. Examples include copy edits, help text corrections, and
small refinements covered by focused checks. Batch routine iterations into the
feature's review when it is still open.

Work items inherit the project default. Set `--ai-review required` or
`--ai-review off` on `task propose` for a standalone task. For shared work, set
`ai-review: required` or `ai-review: off` in the approved work file on main.
A required review uses the project's reviewer configuration. These overrides
affect AI review only. Follow the project's separate delivery and PR rules.
Upgrade work-sync clients before syncing standalone tasks with AI review overrides.
Older clients cannot read those proposal records.

## Configure a review

Edit the top-level `review` array in `coordination-kit.json`. Omit it or use
`[]` to disable review. Each stage can appear once. AI runs before ready.
Standalone projects can add a [PR stage](standalone.md#review-and-merge)
after AI or use PR alone. Shared workspaces manage forge review separately.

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
          "model": {
            "codex": "gpt-6.3-astra",
            "claude": "opus"
          },
          "skill": "global:coordination-work-review"
        }
      ]
    }
  ]
}
```

For existing installations, [migrate the review settings](upgrading.md#migrate-review-settings)
and [refresh installed copies](upgrading.md#refresh-installed-copies).
Standalone task review reads the configured remote-tracking branch.
Shared work review reads the owning repository's local `main`.

Use the same `global:coordination-work-review` reference throughout related
projects that share a review standard. Install the packaged reviewer skill at
`~/.claude/skills/coordination-work-review/SKILL.md` on each review machine.
If Codex also needs to discover the skill interactively, symlink
`~/.codex/skills/coordination-work-review` to that Claude skill directory.
Coordination Kit reads the Claude file directly. Updating it invalidates
prior results under the old standard.

Projects that need a repository-specific standard can use a tracked skill path
such as `skills/work-review/SKILL.md` instead of a `global:` reference. Commit the
configuration and any repository skill to the base branch before submitting a
candidate. Fetch the base branch if your project tracks it through a remote.
Add a reviewer with a distinct name and a different skill for an independent
adversarial pass.

Coordination Kit runs a fresh local reviewer process using Codex or Claude.
Use a rolling alias where the harness supports one. Here `opus` follows
Claude's default Opus version, and `gpt-6.3-astra` names the configured Codex
model explicitly. Reviewers run in sequence and receive the committed diff,
approved scope and prior findings. Reports stay in the repository's common
Git directory and are available from linked worktrees. Review results are
local to that clone.

Use the reviewer skill's maintenance mode to check and update explicit model
pins in the AI stage. A pin update changes the review policy digest.
Running a review leaves the candidate and the configured policy intact.

For an [external install](standalone.md#set-up-an-external-install), keep
`coordination-kit.json` and its skill files in the external directory.
Use a relative skill path there. Reports remain in the external directory.

## Run and resolve a review

For shared work, set `coordinator_root` to the primary coordinator checkout and
run from the candidate checkout after committing the changes.

```sh
ck_work() {
  node "$coordinator_root/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --coordinator-root "$coordinator_root" --repository-root "$PWD" work "$@"
}
ck_work review WORK_ID
ck_work ready WORK_ID
```

For standalone work, pass the same commit to review and
[`task ready`](standalone.md#start-and-build).

```sh
ck task review TASK_ID --head COMMIT
```

Run the suggested review command from the same checkout. Reuse any explicit
checkout and caller options from ready. Pass its exact base if one was supplied.

Read the structured review result before continuing.

- `off` means no AI review ran. Check the item override and configured stages.
- `passed` permits ready for the reviewed commit. Existing review and delivery
  requirements still apply.
- `findings` means the implementer should fix the blocking findings, commit
  the fixes and run review again. Keep advisory feedback outside the gate.
- `provider-failure` means the reviewer did not return a valid report. Correct
  the provider issue and retry the same candidate. Valid reports from the
  other reviewers are reused.
- `needs-decision` means the round limit was reached with unresolved findings.
  Decide whether to revise the scope, change the review policy, or stop the work.
  Repository-managed installs can record that decision with the question workflow.
- `advisory` means `blockOnFail: false` allows ready at the
  round limit. The result still lists the unresolved findings. Provider failures
  always require a retry.

A review applies to the exact candidate commit. An amended or rebased commit
needs a fresh result even if a previous candidate passed.
