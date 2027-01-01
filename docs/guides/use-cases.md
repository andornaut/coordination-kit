# Use cases

Agents normally run most of these commands directly. You don't need to repeat their steps. Use the Bash
examples to inspect an agent's work or request a review yourself.

You want an agent to fix an invoice export. A comma in `Lee, Sam` shifts the total one column to the right.
Record the request before the agent starts so you can later check both why it changed the code and whether the
export works.

Open interactive Bash outside any agent session at the root of a
[project with Coordination Kit installed](getting-started.md#set-up-a-project-by-hand). Use the same shell throughout:

```bash
alias CK='npx --no-install coordination-kit'
```

Replace uppercase placeholders with the values described in each example.

## Start a work item

Use the default branch in the primary checkout. This example assumes a
[running Claude Code session](getting-started.md#start-a-session) for the default role and the
[wake service](getting-started.md#run-the-wake-service). Claude Code makes the fix and Codex reviews it, which the
project's entry in `coordination-kit.json` says with [`"review": { "harness": "codex" }`](getting-started.md#require-a-review).

Adapt the scope to a fix you want the agent to make. Record your approval in the work file:

```bash
CK work new --title 'Fix shifted columns in invoice exports' \
  --approved "user, $(date +%F)" \
  --scope "Keep names with commas or quotes in one CSV field. Preserve column order. \
Add a regression test. Commit the fix and completed work file together." \
  --review
```

With `--review`, the item can't close as done until a review passes. To require that for every item in the project
instead, set `"review": { "harness": "codex", "required": true }` and leave out the flag.

Use the full reference printed after `Wrote`, for example `shop:shop-0001`. `PROJECT` is the part before
`:` and `WORK_ID` is the part after it.

Check the scope before committing. The item becomes available once the file is on the default branch.

```bash
git add -- "docs/work/WORK_ID.md" && \
  git commit -m "Request the invoice export fix (WORK_ID)" -- "docs/work/WORK_ID.md" && \
  CK work take WORK_ID --harness claude
```

From a plain shell, `CK work take` starts the item and notifies the existing Claude session.
Leave the `git worktree add` command it prints to the agent.

## Agree on the approach before the agent builds

Some requests have several reasonable solutions. Suppose you also want to replace the CSV writer, and want to know how
before any code changes. Add `--plan`:

```bash
CK work new --title 'Replace the CSV writer' \
  --approved "user, $(date +%F)" \
  --scope "Use one CSV writer for every export. Keep the current columns and their order." \
  --plan --review
```

Commit the file and have Claude Code take the item as before. The agent writes its approach, the alternatives it
rejected and the risks in the `Plan` section of the work file, commits only that and asks you in its session. Until you
answer, `CK status` shows that the plan waits for your approval. Read it in full, here with `main` as the default branch:

```bash
git show "main:docs/work/WORK_ID.md"
```

Ask for changes or approve it in the agent's session. The agent records your approval in the work file and then builds.
The reviewer checks the change against the plan you approved, and the item can't close as done without your approval.

To ask for a plan for every item, set `"plan": { "required": true }` in the project's entry in `coordination-kit.json`.
Small fixes rarely need one, so the flag is usually enough.

## Work as a team with pull requests

Ada and Sam work on the shop. Its default branch `main` is protected on GitHub: nobody pushes to it, and each pull request needs
a teammate's approval. Ada asks for a change and approves how it is done. Sam reviews the code and merges it.

**Ada asks.** Ada has signed in to GitHub with `gh auth login` and wants a plan, a review by another agent and a pull request:

```bash
CK work new --title 'Export invoices in the customer currency' \
  --approved "user, $(date +%F)" \
  --scope "Add a currency column. Keep the current columns and their order." \
  --plan --review --pr
```

To require all three for every item instead, leave out the flags and add this to the project in `coordination-kit.json`:

```json
"plan": { "required": true },
"review": { "harness": "codex", "required": true },
"pr": { "required": true }
```

`--pr` writes the work file in a new worktree on a branch named after the item. Ada commits it there, not on `main`:

```bash
git -C .worktrees/WORK_ID add -- "docs/work/WORK_ID.md" && \
  git -C .worktrees/WORK_ID commit -m "Request invoices in the customer currency (WORK_ID)" && \
  CK work take WORK_ID --harness claude
```

Leave the commands that it prints to the agent.

**The team sees the request.** Ada's agent pushes the branch and opens a draft pull request. It has no code yet, only the
work file with the scope. The agent adds its plan, commits, pushes and asks Ada. Sam can comment on both in the draft while a
change of mind is still cheap. Once Ada approves the plan in the agent's session, the agent records that and builds.

**The agents finish.** Codex reviews the change, and Claude Code fixes what it finds. Then the agent commits `status: done`, pushes and
marks the pull request as ready. Either of them can see where it stands. Sam runs `git fetch` first, because the item is only on
its branch so far:

```bash
CK status
```

Under `Work`, the item shows `PR #42 is a draft`, `PR #42 waits for review` or `PR #42 has changes requested`.

**Sam reviews and merges on GitHub.** The pull request has the scope, the approved plan, what was checked and the code.
Sam looks at the changes of the work file too, since the agent can edit it on the branch. If Sam requests changes, Ada asks
the agent to fix them on the same branch and to run the review again. Any merge method works. Agents never merge.

**Ada's agent closes the item** after it pulled `main`. [`CK work close`](../reference/commands.md#work-close) checks with GitHub that the
pull request was merged, and that the review still covers the change.

## See what needs your attention

Check the whole workspace without opening each session. This works even when no agents are running:

```bash
CK status
```

Look first for pending questions and unread messages. Under `Sessions`, see who needs your answer. Under `Work`,
look for `blocked` items and the latest commit on the fix branch.

```bash
CK work list
CK work show WORK_ID
```

`CK work list` shows the project's open items. If the fix is `in-progress` but `blocked`, `CK work show` gives the
reason and names the session that has it. You can also see whether its worktree has uncommitted changes.

## Follow up with the agent already working on the project

You find a name that contains both a comma and quotes. Send the example to the open item:

```bash
CK msg send --to PROJECT:WORK_ID \
  --body 'Test with the name Lee, "Sam" and a total of 42.00. Check both fields after reading the CSV back.'
```

The message goes to the assigned session while it runs. If another session takes over, the open message follows the
item. Open messages survive session restarts.

Note the message ID. If the `Delivery` line says `waits`, the message is already queued. If it says `woke`, that
doesn't mean the agent read the message. To check, look for the ID in the history:

```bash
CK msg history PROJECT
```

`took` means a session read the message. `closed` means the message was marked as handled. Neither tells you
whether the agent tested the example. Look for the results in the completed work file.

## Have another agent review the fix

The agent normally requests a review before merging. To request it yourself instead, wait until the agent has
committed the change on the branch named after the item:

```bash
CK work review WORK_ID
```

A fresh Codex agent compares the committed change with the scope in the work file. For example, a fix might handle
commas but lose the quotes around `Sam`. A `Changes required` report shows what the reviewer expected and what it
found. Have Claude Code address the blocking findings on the same branch, commit and repeat the review.

While the item is open, `CK work show WORK_ID` shows the findings if changes are required or the reviewed commit if it
passed. After a pass, have the agent land the fix with `status: done` in the work file.
[Closing the item](../reference/commands.md#work-close) checks that the review covers what landed.

## Why did the agent change this? Was it requested?

You notice a change to the CSV writer shared by several exports. Find the commit that changed it, then replace
`COMMIT` with its short hash:

```bash
git log --oneline -10
git show --name-only COMMIT
```

Look for a file such as `docs/work/shop-0001.md`. You can trace this commit because you asked the agent to commit
the work file with the code. Coordination Kit doesn't automatically link commits to items. If the file is missing,
you can't tell from that alone whether the change was requested.

Use the ID from the filename (`shop-0001`) as `WORK_ID` to see which session took the work and the verdicts
from each review:

```bash
CK work history WORK_ID
```

Compare the original request with the patch:

```bash
git log --reverse -p COMMIT -- "docs/work/WORK_ID.md"
git show COMMIT
```

Read `approved` and `Scope` in the first commit, then any later decisions. Fixing how the shared writer quotes names
could satisfy the request. Reordering the columns would contradict it unless you approved a later change.

## Did I get what I asked for?

`CK work list` shows open items. List finished work too, then search both lists by title if you remember the
problem but not its ID:

```bash
CK work list --state closed
CK work list 'invoice exports'
```

Use just the ID after `:` on the matching line as `WORK_ID` to check how the item ended:

```bash
CK work show WORK_ID
```

For an item closed as `done`, replace `RELEASE` with the commit after `released by commit`. Read `Verification`
and `Outcome` as they were at that revision:

```bash
git show "RELEASE:docs/work/WORK_ID.md"
```

A passing review and a `done` label don't show what the export produced. If the recorded results omit your example,
that's a gap in the evidence, not proof of a bug. Try the export at that revision. In a spreadsheet, `Lee, "Sam"`
should occupy one cell, quotes included, and the total should still be 42 in the original column.

## Get a second opinion on the last commit

The invoice fix changed the shared CSV writer. While the fix is the latest commit, ask a model available to you
in Codex but not in Claude Code to check the other exports. Replace `MODEL` with the
[model name](../reference/configuration.md#model-and-effort) you use in Codex:

```bash
CK session start PROJECT --harness codex --model MODEL \
  --task 'Check the last commit for regressions in other CSV exports. Give steps to reproduce any you find. No edits or tests.'
```

The [one-off task](../reference/commands.md#one-off-tasks) runs in a separate Codex session without changing the
Claude Code session or the project's review settings. It works even without a work item and gives you a message,
not a verdict for `CK work close`.

Note the new address ending in `/task-` and a number. The reviewer sends the result to the project's default role and
closes the task. The review session then ends when idle. You can still read the result from your terminal:

```bash
CK msg history PROJECT
```

Look for the line where the reviewer's address comes **before** `sent`. If it has not appeared yet, check again
later. Copy the ID between `sent` and `to` and replace `MESSAGE_ID` with it:

```bash
CK msg show MESSAGE_ID
```

The review appears under `Body`.

## After the review

Check the reported version before retrying the export. With [delivery configured](delivery.md), run:

```bash
CK status
```

Under `Work`, look for the commit subject under `Ships next` or `Pushed, not live`. The latter means the fix reached
the remote but isn't part of the reported live version yet.

The invoice fix may have shipped [with other changes](delivery.md#what-ships-together). Ask your agent to check
the CI result for that push and whether any recorded deployment includes the fix. To investigate a delay, follow the
[Delivery Kit walkthrough](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/use-cases.md).
