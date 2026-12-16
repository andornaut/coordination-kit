# Review work with AI agents

AI review is an opt-in ready check for shared work items and standalone tasks.
Run it when the work is feature complete and the candidate checks pass. The
reviewers inspect the candidate. The implementing agent owns fixes.

## Configure a review

Add `coordination-kit-review.json` at the repository root. If this file is absent,
the existing ready workflow applies. This example allows two rounds with one
reviewer. Configure one to five rounds and up to eight reviewers. Replace
`YOUR_CODEX_MODEL` with a model available to your Codex account.

```json
{
  "rounds": 2,
  "onExhausted": "needs-decision",
  "reviewers": [
    {
      "name": "correctness",
      "model": "YOUR_CODEX_MODEL",
      "skill": "global:coordination-work-review"
    }
  ]
}
```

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

Coordination Kit runs a fresh local `codex exec` process for each reviewer in
sequence. The reviewer receives the committed diff, the approved scope and
prior findings. Reports stay in the repository's common Git directory and
are available from linked worktrees. Review results are local to that clone.

## Run and resolve a review

For shared work, set `coordinator_root` to the primary coordinator checkout and
run from the candidate checkout after committing the changes.

```sh
ck work review WORK_ID --repository-root "$PWD" --coordinator-root "$coordinator_root"
ck work ready WORK_ID --repository-root "$PWD" --coordinator-root "$coordinator_root"
```

For standalone work, pass the same commit to review and
[`task ready`](standalone.md#start-and-build).

```sh
ck task review TASK_ID --head COMMIT
```

Read the structured review result before continuing.

- `passed` permits ready for the reviewed commit. Existing review and delivery
  requirements still apply.
- `findings` means the implementer should fix the blocking findings, commit
  the fixes and run review again. Keep advisory feedback outside the gate.
- `provider-failure` means the reviewer did not return a valid report. Correct
  the provider issue and retry the same candidate. Valid reports from the
  other reviewers are reused.
- `needs-decision` means the round limit was reached with unresolved findings.
  Use the normal question workflow to resolve whether to revise the scope,
  change the committed review policy, or stop the work.
- `advisory` means the configured `onExhausted` policy allows ready at the
  round limit. The result still lists the unresolved findings. Provider failures
  always require a retry.

A review applies to the exact candidate commit. An amended or rebased commit
needs a fresh result even if a previous candidate passed.
