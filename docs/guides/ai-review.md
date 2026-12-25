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

Work items inherit the project default. Pass `--ai-review required` or
`--ai-review off` to `work new`, or set `ai-review: required` or `ai-review: off`
in the work file on the app's default branch. A required review uses the project's reviewer configuration. These
overrides affect AI review only. Follow the project's separate delivery and PR
rules.

## Configure a review

Add an AI stage to the top-level `review` array in `coordination-kit.json`.
[Review](../reference/configuration.md#review) defines each key. `runByDefault` and `blockOnFail`
default to `false`. This example reviews every item, blocks ready while findings remain after two
rounds and names three reviewers:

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
          "model": { "codex": "gpt-6.3-astra", "claude": "opus" }
        },
        {
          "name": "security",
          "model": { "claude": "opus" },
          "instructions": "docs/review/security.md"
        },
        {
          "name": "tests",
          "model": { "codex": "gpt-6.3-astra" },
          "instructions": "docs/review/tests.md"
        }
      ]
    }
  ]
}
```

### Choose reviewers per harness

A reviewer runs only in sessions of a harness its `model` names. The review's harness is the
caller's session, else the session of the item's crew lead. In the example, a review from a Claude
session runs `correctness` and `security` with `opus`, and one from a Codex session runs
`correctness` and `tests` with `gpt-6.3-astra`. The result's `reviewers` lists each reviewer that
ran with its harness and model.

The review policy digest covers the reviewers that ran, with their harness, model and
instructions, so it is the same for every review from one harness. A result recorded under one harness
does not satisfy a review required under the other: run the review from the session that runs
`work ready`. `model` is always an object; a string is `config-invalid`.

Review reads the configuration, the instructions it names and the item's work file
(`<app path>/docs/work/<id>.md`) on the app checkout's local default branch.

### Give a reviewer its instructions

A reviewer without `instructions` follows the ones that Coordination Kit ships, which
[`work review-instructions`](../reference/commands.md#work-review-instructions) prints. An agent
can run that command for any other review too.

To replace them for one reviewer, set its `instructions` to a file tracked in the app's checkout,
relative to its root, such as `docs/review/security.md`. The reviewer gets only that file. Commit
the configuration and the file to the base branch before submitting a candidate. Fetch the base
branch if your project tracks it through a remote. Add a reviewer with a distinct name and other
instructions for an independent adversarial pass.

New instructions, in the project or in a Coordination Kit upgrade that changes the shipped ones,
invalidate the results recorded under the old ones.

Coordination Kit runs a fresh local reviewer process using the review's harness.
Use a rolling alias where the harness supports one. Here `opus` follows
Claude's default Opus version, and `gpt-6.3-astra` names the configured Codex
model explicitly. Reviewers run in sequence and receive the committed diff,
the item's scope and prior findings. Reports stay in the checkout's common
Git directory and are available from linked worktrees. Review results are
local to that clone.

Running a review leaves the candidate and the configured policy intact.

### Maintain reviewer models

1. Find the stage with `"type": "ai"` in the `review` array of `coordination-kit.json` on the
   app's default branch. Without one there are no pins to maintain.
2. Compare each configured model with the harness's model inventory. Keep a rolling alias, such as
   `opus`. Update an exact pin only when the inventory confirms a newer model in the same family,
   never by inferring it from a name, and leave it when no inventory is available.
3. Change only the model: keep the other harness entries, reviewer names and instructions, round limits,
   gate settings and stage order. Commit the change through the project's usual process; it
   changes the review policy digest.

## Run and resolve a review

Commit the changes and run review from the candidate checkout, which must belong to the item's app. It reviews that
checkout's `HEAD`. Use the [CLI helper](getting-started.md#define-the-cli-helper)
with the workspace or project root.

```sh
ck work review dashboard:dash-0001
ck work ready dashboard:dash-0001 --summary "Documents the Dashboard URL." --evidence ci:run-42
```

When `work ready` refuses with `ai-review-required`, it names the review command
to run. Run it from the same checkout.

Read the structured review result before continuing. `work review` exits 0 for `off`,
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
- `advisory` means `blockOnFail: false`, the default, allows ready at the
  round limit. The result still lists the unresolved findings. Provider failures
  always require a retry.

A review applies to the exact candidate commit. An amended or rebased commit
needs a fresh result even if a previous candidate passed.
