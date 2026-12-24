# Operations

Run these from the primary checkout with the [CLI helper](getting-started.md#define-the-cli-helper).
[Commands](../reference/commands.md) gives each command's syntax and output.

## Check what needs attention

| Question                                   | Command           | Reports                                                                     |
| ------------------------------------------ | ----------------- | --------------------------------------------------------------------------- |
| What is waiting on a person or a crew?     | `ck status`       | Pending questions, unread messages with their wake evidence, stale channels |
| Which work items are open?                 | `ck work list`    | The app's open items with their milestones; `--all` for every app           |
| What is the state of one item?             | `ck work show ID` | Owner, state, store record, assignee, branch and worktree                   |
| What happened to one message and its wake? | `ck msg show ID`  | The message, who has it, and the outcome and reason of its latest wake      |

A crew takes its own messages with `ck msg inbox` and closes each one once handled; see [read and close messages](../reference/messages.md#read-and-close-messages).

## Recover a wake

A wake only prompts a recipient: the message stays in its inbox whatever the outcome, and the
recipient can run `ck msg inbox` at any time. Read the outcome with `ck msg show ID`.

| Reason                       | Action                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `recipient-question-pending` | None: the wake follows when the question is answered or cancelled.                  |
| `session-not-running`        | None: start a session of the crew, or wait for one; the messages wait in the inbox. |
| `workspace-wake-paused`      | Run `ck wake resume` when wakes should start again.                                 |
| `wake-server-stale`          | Reconnect the wake server with `/mcp`, or restart the Claude session.               |

An `accepted` wake stays outstanding until the recipient reads its inbox. Further messages from
the senders it covers coalesce into it; a message from any other sender gets a new wake. After
three wakes since the recipient's last inbox read that failed or were refused for a reason other
than its own question or a wake pause, the watchdog sends one
[wake failure report](../reference/store.md#wake-failure-reports) to the default crew of the app at
`.`. [Wakes](../reference/store.md#wakes) lists every guard and outcome.

## Pause wakes

`ck wake pause` waits for wakes in progress, then withholds new ones across the workspace.
Messages are still stored and inboxes stay readable. `ck wake resume` restarts wakes and
`ck status` reports the pause as `wakes.paused`; see [workspace wake pause](../reference/store.md#workspace-wake-pause).

## Allow Claude Code's own session messages

Claude Code sessions can also message each other directly, without Coordination Kit. By default, a
session that bypasses permission prompts, such as one started with `--dangerously-skip-permissions`,
holds a message from a session that does not, auto mode included, until you approve it. An
interactive session drops the message when the dialog stays unanswered, after five minutes by
default. `ck msg send` is unaffected: its message stays in the inbox.

To deliver these messages without a prompt, set this in `~/.claude/settings.json`, or change
**Messages from your other sessions** in `/config`:

```json
{ "crossSessionInbound": "accept" }
```

Any local session can then instruct a session that runs without permission checks. A project's
settings can only make the value stricter (`hold` or `refuse`). See Claude Code's
[cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging).

## Rename an app or a crew

[`app rename` and `crew rename`](../reference/commands.md#app-rename-and-crew-rename) rename an app, `ck app rename OLD NEW`, or
one crew of an app, `ck crew rename APP/OLD APP/NEW`. Run it as the operator or from a session of that app. Commit `coordination-kit.json` and the work files whose `crew`
it rewrote, then update the scripts, instructions and other kits' configuration that name the
former ID: it no longer addresses anything. Sessions move to the new crew, and those named after the
old one are renamed, so stop them first. Their history reads under the new names.

To rename the workspace coordinator, the app at `.`, rename its app. It keeps receiving
[wake failure reports](../reference/configuration.md#wake-failure-reports):

1. From the coordinator's session, or a plain shell, run `ck app rename game-coordinator games-workspace`.
   It renames the app in `coordination-kit.json`, records the rename in the store, moves its
   sessions to the new crew and rewrites the work files owned by `game-coordinator`.
2. Commit `coordination-kit.json` and the rewritten work files.
3. Run `ck crew join` in the coordinator's session: it prints the new crew. Messages, questions
   and work recorded as `game-coordinator` read as `games-workspace`.

## Move an app to another root

An app belongs to [one root](../reference/configuration.md#one-root-per-app). To move it:

1. End its sessions and finish or cancel its started work. `ck app retire APP` refuses with
   `retire-blocked` and lists each one left.
2. From a plain shell or the coordinator's session, run `ck app retire APP`, then commit
   `coordination-kit.json`. The app's history stays readable in this root's store. Settle each
   question and message that the output lists as still open.
3. Add the app to the other root's `coordination-kit.json`, commit it, and run `ck crew join CREW`
   in each crew's new session there. The app's work files stay in its checkout, so that root's
   `work list` reads them.
4. Update the scripts, instructions and other kits' configuration that name the former root.

## Upgrade

1. Install the new release as in the [README](../../README.md#get-started), step 1, and commit
   `package.json` and `package-lock.json`. `ck --version` prints the new version.
2. Run `ck store verify` to verify the journal under the new version.
3. Run `ck crew join` in each session: it refreshes the managed `AGENTS.md` section. A running
   wake server [replaces itself](../reference/messages.md#replacement-after-an-install).

## Back up, verify and restore the store

The state directory `.coordination-kit/` is ignored by Git, so back it up separately from the
repository. `ck store verify` verifies the event hash chain and writes nothing.

A journal that cannot be read refuses with `journal-corrupt` or `journal-chain-broken`, and
`ck status` reports the store as unavailable with that code. To restore, replace
`.coordination-kit/` with the backup copy, then run `ck store verify`.

## Remove the kit

A standalone project holds the kit in these places; work files and crew instructions are the
project's own and stay.

| Remove                                              | With                                                         |
| --------------------------------------------------- | ------------------------------------------------------------ |
| The package and its pin                             | `npm uninstall @andornaut/coordination-kit`, then commit     |
| `coordination-kit.json`                             | `git rm`, then commit                                        |
| The state directory `.coordination-kit/`            | Delete it                                                    |
| The managed section of the untracked `AGENTS.md`    | Delete the lines from its `BEGIN` marker to its `END` marker |
| The `/AGENTS.md` line `init` added                  | Delete it from `.git/info/exclude`                           |
| The wake server entry of a Claude MCP configuration | Delete the `coordination-kit` entry                          |

## Prune the store

[`store prune`](../reference/commands.md#store-prune) removes the history that no longer
carries live state from the store. Setup and everyday coordination do not need it.
`ck store prune --before 2026-11-01` keeps everything that ended on or after that date, such as
recent message history.

The prune holds the writer lock while it writes a fresh journal of the events that still carry live
state and swaps it in. Open messages, outstanding wakes, the latest start of each session, open work
records and the finish of each finished item, and every question and rename stay. Closed messages,
settled wakes, earlier session starts and the other events of finished work go. Writers that meet
the lock wait, then retry on the transient `journal-busy`. An interrupted prune leaves the old or
the new journal whole; the next write finishes or discards the swap.

## Summarize old work

Closed work files pile up, and later ones reverse earlier ones. Replace the ones that closed first
with a few [topic summaries](../reference/work-files.md#summaries). Run `summary start` and
`summary close` in the same worktree, since each reads the summaries of the worktree it runs in:

1. Ask an agent to run `ck summary start --limit 50%`, or with a count such as `--limit 50` or a
   cutoff such as `--before 2026-11-01`, and to follow what it prints. It writes or updates
   `docs/summaries/`. When a [size limit](../reference/configuration.md#apps-and-crews) is close,
   the command warns and the agent asks you whether to raise it.
2. The agent runs `ck summary close`, which dates the summaries, writes their index and checks them,
   then deletes the work files they cover, the links to those files and their store records. It
   refuses while a work file is cited by no summary, until the agent confirms that nothing in it was
   lost. If the agent stops halfway, run `ck summary start` again: it resumes with the same files.
3. Read the summaries, and any reference doc the agent moved a rule to. Git still has the deleted
   files, but nothing restores the store records.
4. Commit the summaries and the deletions together, and land the commit on the default branch.
5. In every other clone, pull the default branch, then run `ck summary close`. Until then that
   clone's store keeps its records of the covered items.

With [`workSync`](standalone.md#share-work-through-git), a sync that runs before the commit is on
the clone's default branch brings the deleted store records back, and every work command that
records a change runs a sync. Run `ck summary close` again after the commit to remove them.

Repeat the steps when closed work has piled up again. The agent then corrects the existing summaries
from the newer work files.

## Clean up temporary artifacts

Record a verified reference in the existing work item or message when consumers can resolve it for
as long as needed, such as a commit and path, a published asset and checksum, or an evidence
record. Verify the match and consumer access before releasing a copy.

Keep a disposable payload only for a current need that a reference cannot serve. Each payload has
one owner, linked to its work or operation, with its consumer, purpose and release boundary visible
there. When the last consumer releases it, verify that no live work or job still
needs it, keep the small durable evidence that verifies the result, then let the owner remove the
exact payload. The owner stays responsible until that release.

Before removing a crew's or a worker's resource, such as a worktree, branch or scratch folder, check
`ck crew list` and `ck work show ID` for a consumer. Close or continue each linked message as
[read and close messages](../reference/messages.md#read-and-close-messages) describes.

### After release

Record the work ID, app, released Git revision, compact outcome and relevant check and delivery IDs
in the [work record](../reference/work-files.md#verification). Retire generated proof files, logs, screenshots,
input snapshots and build outputs once their current use ends. Keep published distribution
assets, required recovery copies and payloads with a current consumer, or open decision, each
with its owner, reason and release boundary.
