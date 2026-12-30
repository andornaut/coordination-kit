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

## Start a work item

Use the default branch in the primary checkout. This example assumes a
[running Claude Code session](getting-started.md#start-a-session) for the default role and the
[wake service](getting-started.md#run-the-wake-service). Claude Code makes the fix and the project uses
[Codex for review](getting-started.md#require-a-review) (`"review": { "harness": "codex" }`).

Adapt the scope to a fix you want the agent to make. Record your approval in the work file:

```bash
CK work new --title 'Fix shifted columns in invoice exports' \
  --approved "user, $(date +%F)" \
  --scope "Keep names with commas or quotes in one CSV field. Preserve column order. \
Add a regression test. Commit the fix and completed work file together."
```

Enter the full reference after `Wrote`, for example `shop:shop-0001`. Bash splits it into the project and item ID:

```bash
IFS=: read -r -p 'Project:work ID: ' project item
```

Check the scope before committing. The item becomes available once the file is on the default branch.

```bash
git add -- "docs/work/$item.md" && \
  git commit -m "Plan the invoice export fix ($item)" -- "docs/work/$item.md" && \
  CK work take "$item" --harness claude
```

From a plain shell, `CK work take` starts the item and notifies the existing Claude session.
Leave the `git worktree add` command it prints to the agent.

## See what needs your attention

Check the whole workspace without opening each session. This works even when no agents are running:

```bash
CK status
```

Look first for pending questions and unread messages. Under `Sessions`, see who needs your answer. Under `Work`,
look for `blocked` items and the latest commit on the fix branch.

```bash
CK work list
CK work show "$item"
```

`CK work list` shows the project's open items. If the fix is `in-progress` but `blocked`, `CK work show` gives the
reason and names the session that has it. You can also see whether its worktree has uncommitted changes.

## Follow up with the agent already working on the project

You find a name that contains both a comma and quotes. Send the example to the open item:

```bash
CK msg send --to "$project:$item" \
  --body 'Test with the name Lee, "Sam" and a total of 42.00. Check both fields after reading the CSV back.'
```

The message goes to the assigned session while it runs. If another session takes over, the open message follows the
item. Open messages survive session restarts.

Note the message ID. If the `Delivery` line says `waits`, the message is already queued. If it says `woke`, that
doesn't mean the agent read the message. To check, look for the ID in the history:

```bash
CK msg history "$project"
```

`took` means a session read the message. `closed` means the message was marked as handled. Neither tells you
whether the agent tested the example. Look for the results in the completed work file.

## Have another agent review the fix

The agent normally requests a review before merging. To request it yourself instead, wait until the agent has
committed the change on the branch named after the item:

```bash
CK work review "$item"
```

A fresh Codex agent compares the committed change with the scope in the work file. For example, a fix might handle
commas but lose the quotes around `Sam`. A `Changes required` report shows what the reviewer expected and what it
found. Have Claude Code address the blocking findings on the same branch, commit and repeat the review.

While the item is open, `CK work show "$item"` shows the findings if changes are required or the reviewed commit if it
passed. After a pass, have the agent land the fix with `status: done` in the work file.
[Closing the item](../reference/commands.md#work-close) checks that the review covers what landed.

## Why did the agent change this? Was it requested?

You notice a change to the CSV writer shared by several exports. Find the commit that changed it, then enter
its short hash:

```bash
git log --oneline -10
read -r -p 'Commit to check: ' change && \
  git show --name-only "$change"
```

Look for a file such as `docs/work/shop-0001.md`. You can trace this commit because you asked the agent to commit
the work file with the code. Coordination Kit doesn't automatically link commits to items. If the file is missing,
you can't tell from that alone whether the change was requested.

Enter the ID from the filename (`shop-0001`) to see which session took the work and the verdicts from each review:

```bash
read -r -p 'Work ID: ' item && \
  CK work history "$item"
```

Compare the original request with the patch:

```bash
git log --reverse -p "$change" -- "docs/work/$item.md"
git show "$change"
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

Enter just the ID after `:` on the matching line to check how the item ended:

```bash
read -r -p 'Work ID: ' item && \
  CK work show "$item"
```

For an item closed as `done`, enter the commit after `released by commit`. Read `Verification` and `Outcome` as they
were at that revision:

```bash
read -r -p 'Released commit: ' release && \
  git show "$release:docs/work/$item.md"
```

A passing review and a `done` label don't show what the export produced. If the recorded results omit your example,
that's a gap in the evidence, not proof of a bug. Try the export at that revision. In a spreadsheet, `Lee, "Sam"`
should occupy one cell, quotes included, and the total should still be 42 in the original column.

## Get a second opinion on the last commit

The invoice fix changed the shared CSV writer. While the fix is the latest commit, ask a model available to you
in Codex but not in Claude Code to check the other exports. Enter the
[model name](../reference/configuration.md#model-and-effort) you use in Codex:

```bash
read -r -p 'Codex model: ' model && \
  CK session start "$project" --harness codex --model "$model" \
    --task 'Check the last commit for regressions in other CSV exports. Give steps to reproduce any you find. No edits or tests.'
```

The [one-off task](../reference/commands.md#one-off-tasks) runs in a separate Codex session without changing the
Claude Code session or the project's review settings. It works even without a work item and gives you a message,
not a verdict for `CK work close`.

Note the new address ending in `/task-` and a number. The reviewer sends the result to the project's default role and
closes the task. The review session then ends when idle. You can still read the result from your terminal:

```bash
CK msg history "$project"
```

Look for the line where the reviewer's address comes **before** `sent`. If it has not appeared yet, check again
later. Copy the ID between `sent` and `to`, then enter it at this prompt:

```bash
read -r -p 'Review message ID: ' result && \
  CK msg show "$result"
```

The review appears under `Body`.

## After the review

Before retrying the export in production, check whether the fix is live. With [delivery configured](delivery.md), run:

```bash
CK status
```

Under `Work`, look for the commit subject under `Ships next` or `Pushed, not live`. The latter means the fix reached
the remote but isn't part of the reported live version yet.

The invoice fix may have shipped [with other changes](delivery.md#what-ships-together). Ask your agent to check
CI and deployment for the push that included the fix, not just the latest push. To investigate a delay, follow the
[Delivery Kit walkthrough](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/use-cases.md).
