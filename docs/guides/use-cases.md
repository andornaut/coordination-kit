# Use cases

Run the examples in order in one terminal, outside any agent session. Start in the root of a
[project with Coordination Kit installed](getting-started.md#set-up-a-project-by-hand).

## See what needs your attention

When you return to the project, check for work waiting on you, even if no agents are running:

```sh
npx --no-install coordination-kit status
npx --no-install coordination-kit work list
```

`status` shows pending questions and unread messages first. Under `Sessions`, look for an agent waiting for your
answer. Under `Work`, look for items marked `blocked`. `work list` shows the project's open items and their progress.
On a new project, expect `No work items`.

## Follow up with the agent already working on the project

For this example and the review, use a project with at least one commit, a
[running Claude Code session](getting-started.md#start-a-session) and the
[wake service](getting-started.md#run-the-wake-service).

```sh
npx --no-install coordination-kit session list
```

Find your Claude session in the list. For example, if the line reads `- demo, default: claude (lead)`,
enter `demo` at this prompt:

```sh
printf 'Project address: '; read -r address
```

Ask that agent which check to run before sharing your change:

```sh
npx --no-install coordination-kit msg send --to "$address" --harness claude \
  --body 'Which check should I run before pushing? Show the command in your session. Do not run it or edit files.'
```

The command prints a message ID and a `Delivery` line. To check whether the agent handled it, find that ID in the history:

```sh
npx --no-install coordination-kit msg history "$address"
```

`took` means the agent read the message. `closed` means it marked the request handled. To read the answer, open the
Claude session in another terminal with the `tmux attach` command that `session start` printed.

## Get a second opinion on the last commit

Keep the same terminal and `address` from the previous example. Ask a separate agent to look for regressions
without interrupting the original session:

```sh
npx --no-install coordination-kit session start "$address" --harness claude \
  --task 'Review the last commit for regressions. Give steps to reproduce any you find. No edits or tests.'
```

Note the new address ending in `/task-` and a number. The reviewer sends the result to the original role and closes
the task. The review session then ends when idle. You can still read the result from your terminal:

```sh
npx --no-install coordination-kit msg history "$address"
```

Look for the line where the reviewer's address comes **before** `sent`. If it has not appeared yet, check again
later. Copy the ID between `sent` and `to`, then enter it at this prompt:

```sh
printf 'Review message ID: '; read -r result && \
  npx --no-install coordination-kit msg show "$result"
```

The review appears under `Body`.

## After the review

For the next step, try the [Delivery Kit walkthrough](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/use-cases.md).
Once you [set up delivery](delivery.md), you can check whether the reviewed commit is live without leaving this terminal:

```sh
npx --no-install coordination-kit status
```

Under `Work`, look for the commit under `Ships next` or `Pushed, not live`. The latter means it reached the
remote but isn't part of the reported live version yet.
