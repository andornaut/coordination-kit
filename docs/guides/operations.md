# Operations

Run these from the primary checkout with the [CLI helper](getting-started.md#define-the-cli-helper).
[Commands](../reference/commands.md) gives each command's syntax and output.

## Check what needs attention

| Question                                   | Command           | Reports                                                                                   |
| ------------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------- |
| What is waiting on a person or a role?     | `ck status`       | Pending questions, unread messages with their wake evidence, active holds, stale channels |
| Which work items are open?                 | `ck work list`    | Open items with their milestones                                                          |
| What is the state of one item?             | `ck work show ID` | Owner, state, store record and covering holds                                             |
| What happened to one message and its wake? | `ck msg show ID`  | The message, its first wake and its latest outcome, reason, blocker and next action       |

A role collects its own messages with `ck msg inbox` and closes each one once handled; see [read and close messages](../reference/messages.md#read-and-close-messages).

## Recover a wake

A wake only prompts a recipient: the message stays in its inbox whatever the outcome, and the
recipient can run `ck msg inbox` at any time. Read the outcome with `ck msg show ID`.

| Reason                                                     | Action                                                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `recipient-question-pending`, `recipient-hold-active`      | None: the wake follows when the question is answered or cancelled, or the hold is released.         |
| `session-not-running`                                      | None: start a session of the crew, or wait for one; the messages wait in the inbox.                 |
| `workspace-wake-paused`                                    | Run `ck wake resume` when wakes should start again.                                                 |
| `wake-server-stale`                                        | Reconnect the wake server with `/mcp`, or restart the Claude session.                               |
| `codex-replacement-missing`, `codex-replacement-ambiguous` | The session's Codex thread is archived: run `ck crew leave SESSION`, then `ck crew join CREW`.      |

An `accepted` wake stays outstanding until the recipient reads its inbox. Further originals from
the senders it covers coalesce into it; an original from any other sender gets a new wake. After
three wakes since the recipient's last inbox read that failed or were guarded for a reason other
than its own question, a hold or a wake pause, the watchdog sends one
[wake failure report](../reference/store.md#wake-failure-reports) to the default role of the app at
`.`. [Wakes](../reference/store.md#wakes) lists every guard and outcome.

## Pause wakes

`ck wake pause` waits for wakes in progress, then withholds new ones across the workspace.
Messages are still stored and inboxes stay readable. `ck wake resume` restarts wakes and
`ck status` reports the pause as `wakes.paused`; see [workspace wake pause](../reference/store.md#workspace-wake-pause).

## Rename an app or a role

[`app rename` and `crew rename`](../reference/commands.md#app-rename-and-crew-rename) rename an app, `ck app rename OLD NEW`, or
one crew of an app, `ck crew rename APP/OLD APP/NEW`. Run it as the operator or from a session of that app. Commit `coordination-kit.json` and the work files whose `owner`
it rewrote, then update the scripts, instructions and other kits' configuration that name the
former ID: it no longer addresses anything. Sessions keep their names and move to the new crew,
and their history reads under it.

To rename the workspace coordinator, the app at `.`, rename its app. It keeps receiving
[wake failure reports](../reference/configuration.md#wake-failure-reports):

1. From the coordinator's session, or a plain shell, run `ck app rename game-coordinator games-workspace`.
   It renames the app in `coordination-kit.json`, records the rename in the store, moves its
   sessions to the new crew and rewrites the work files owned by `game-coordinator`.
2. Commit `coordination-kit.json` and the rewritten work files.
3. Run `ck crew join` in the coordinator's session: it prints the new crew. Messages, questions,
   holds and work recorded as `game-coordinator` read as `games-workspace`.

## Move an app to another root

An app belongs to [one root](../reference/configuration.md#one-root-per-app). To move it:

1. Settle what keeps it in this root: end its sessions, release the holds on it, answer or cancel
   its questions, close the messages to it, finish or cancel its
   started work and commit the closing status of work files whose items are closed. `ck app retire APP` refuses with `retire-blocked` and lists each one left.
2. From a plain shell or the coordinator's session, run `ck app retire APP`, then commit
   `coordination-kit.json`. The app's history stays readable in this root's store.
3. Add the app to the other root's `coordination-kit.json`, commit it, and run `ck crew join CREW`
   in each role's new session there. The app's work files stay in its checkout, so that root's
   `work list` reads them.
4. Update the scripts, instructions and other kits' configuration that name the former root.

## Back up and verify the store

The state directory `.coordination-kit/` is ignored by Git, so back it up separately from the
repository. `ck store rebuild` verifies the event hash chain and replays every projection from the
events.

## Prune the store

[`store prune`](../reference/commands.md#store-prune) is the only command that shrinks the store.
Setup and everyday coordination do not need it. `ck store prune` holds the writer lock while it
writes a fresh journal of the events that still carry live state and swaps it in. Open messages,
outstanding wakes, each role's latest session, open work records and the finish of each finished
item, and every question, decision, hold, rename and retirement stay. Closed messages, settled wakes,
earlier sessions and the other events of finished work go. Writers that meet the lock wait, then
retry on the transient `journal-busy`. An interrupted prune leaves the old or the new journal
whole; the next command finishes or discards the swap.

## Clean up temporary artifacts

Record a verified reference in the existing work item or message when consumers can resolve it for
as long as needed, such as a commit and path, a published asset and checksum, or an evidence
record. Verify the match and consumer access before releasing a copy.

Keep a disposable payload only for a current need that a reference cannot serve. Each payload has
one owner, linked to its work or operation, with its consumer, purpose and release boundary visible
there. When the last consumer releases it, verify that no live work, hold or job still
needs it, keep the small durable evidence that verifies the result, then let the owner remove the
exact payload. The owner stays responsible until that release.

Before removing a role's or a worker's resource, such as a worktree, branch or scratch folder, check
`ck crew list`, `ck work show ID` and wake receipts for a
consumer. Close or continue each linked message as
[read and close messages](../reference/messages.md#read-and-close-messages) describes.

### After release

Record the work ID, app, released Git revision, compact outcome and relevant check and delivery IDs
in the [work record](../reference/work-files.md#verification). Retire generated proof files, logs, screenshots,
input snapshots and build outputs once their current use ends. Keep published distribution
assets, required recovery copies and payloads with a current consumer, open decision or hold, each
with its owner, reason and release boundary.
