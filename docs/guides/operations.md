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
| `recipient-unbound`                                        | Run `ck role join ADDRESS` in the role's session.                                                   |
| `workspace-wake-paused`                                    | Run `ck wake resume` when wakes should start again.                                                 |
| `channel-server-stale`                                     | Reconnect the channel with `/mcp`, or restart the Claude session.                                   |
| `codex-replacement-missing`, `codex-replacement-ambiguous` | The bound Codex thread is archived: run `ck role join ADDRESS --replace` in the role's new session. |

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

## Move roles between harnesses

A [handoff](../reference/store.md#handoffs) moves roles between supported harnesses. The user's
request authorizes all phases for the selected roles and destination harness.

1. A bound source runs `ck handoff open --harness HARNESS ADDRESS...`. For a pull from an unbound
   target, Workspace Kit opens the same scope from an authorized operator context outside agent
   ancestry. Omit addresses only for an authorized workspace-wide move.
2. Launch and verify only the selected targets through Workspace Kit. Each runs
   `ck role join ADDRESS` (Vibe joins through its native startup hook).
3. Inspect `git worktree list`, `ck work list`, `ck status ADDRESS` and inbox originals. Request
   a note only for necessary ephemeral information; an available source can leave it open using
   `ck msg send --to ADDRESS --key handoff-note-ID --body-file FILE`. Preserve worktrees, WIP, blockers, independent
   holds and pending questions.
4. A cooperating source parks its work and workers at a safe boundary, then runs `ck handoff ready`.
   If it is unavailable, Workspace Kit verifies that the exact source has ended or is safely parked.
   Its target runs `ck handoff ready ADDRESS` without requiring the source to answer or have credits.
   Use an authorized operator context for other roles. A timeout, exhausted quota or missing
   visibility alone is insufficient. `ck handoff wait ID --until ready` observes readiness.
5. After rechecking scope, readiness and verified target bindings, the target runs
   `ck handoff send ID` and `ck handoff complete ID`, which starts the targets' sessions.
   Collect the inbox and resume approved work within existing holds and question gates.

`ck handoff cancel ID` keeps every role on its source harness. See the
[target-driven handoff](../reference/commands.md#target-driven-handoff).

## Rename an app or a role

[`role rename`](../reference/commands.md#role-rename) renames an app, `ck role rename OLD NEW`, or
one role of an app, `ck role rename APP/OLD APP/NEW`. Run it as the operator or from a session of that app, with no
open handoff for the renamed roles. Commit `coordination-kit.json` and the work files whose `owner`
it rewrote, then update the scripts, instructions and other kits' configuration that name the
former ID: it no longer addresses anything. Bound sessions keep their bindings under the new name,
and their history reads under it.

To rename the workspace coordinator, the app at `.`, rename its app. It keeps receiving
[wake failure reports](../reference/configuration.md#wake-failure-reports):

1. Finish or cancel any open handoff of the coordinator.
2. From the coordinator's session, or a plain shell, run `ck role rename game-coordinator games-workspace`.
   It renames the app in `coordination-kit.json`, records the rename in the store, renames the
   registry key with its bindings and rewrites the work files owned by `game-coordinator`.
3. Commit `coordination-kit.json` and the rewritten work files.
4. Run `ck role join` in the coordinator's session: it prints the new role. Messages, questions,
   holds and work recorded as `game-coordinator` read as `games-workspace`.

## Move an app to another root

An app belongs to [one root](../reference/configuration.md#one-root-per-app). To move it:

1. Settle what keeps it in this root: end its sessions, release the holds on it, answer or cancel
   its questions, finish or cancel its handoffs, close the messages to it, finish or cancel its
   started work and commit the closing status of work files whose items are closed. `ck role retire APP` refuses with `retire-blocked` and lists each one left.
2. From a plain shell or the coordinator's session, run `ck role retire APP`, then commit
   `coordination-kit.json`. The app's history stays readable in this root's store.
3. Add the app to the other root's `coordination-kit.json`, commit it, and run `ck role join ADDRESS`
   in each role's new session there. The app's work files stay in its checkout, so that root's
   `work list` reads them.
4. Update the scripts, instructions and other kits' configuration that name the former root.

## Fix the skill layout

`role join` installs the managed skills only into the
[project skill layout](getting-started.md#link-the-project-skills): `.agents/skills/` with the
link `.claude/skills` to `../.agents/skills`. It refuses any other layout with
`skills-layout-invalid`, whose `reason` names the path and the fix, and leaves the role unjoined.
Move the project's own skills from `.claude/skills` or `.codex/skills` into `.agents/skills`,
replace `.claude/skills` with the link, commit the result in each checkout, then run `role join`
again.

## Back up and verify the store

The state directory `.coordination-kit/` is ignored by Git, so back it up separately from the
repository. `ck store rebuild` verifies the event hash chain and replays every projection from the
events.

## Prune the store

[`store prune`](../reference/commands.md#store-prune) is the only command that shrinks the store.
Setup and everyday coordination do not need it. `ck store prune` holds the writer lock while it
writes a fresh journal of the events that still carry live state and swaps it in. Open messages,
outstanding wakes, each role's latest session, open work records and the finish of each finished
item, and every question, decision, hold, handoff, rename and retirement stay. Closed messages, settled wakes,
earlier sessions and the other events of finished work go. Writers that meet the lock wait, then
retry on the transient `journal-busy`. An interrupted prune leaves the old or the new journal
whole; the next command finishes or discards the swap.

## Clean up temporary artifacts

Record a verified reference in the existing work item or message when consumers can resolve it for
as long as needed, such as a commit and path, a published asset and checksum, or an evidence
record. Verify the match and consumer access before releasing a copy.

Keep a disposable payload only for a current need that a reference cannot serve. Each payload has
one owner, linked to its work or operation, with its consumer, purpose and release boundary visible
there. When the last consumer releases it, verify that no live work, hold, job or handoff still
needs it, keep the small durable evidence that verifies the result, then let the owner remove the
exact payload. The owner stays responsible until that release.

Before removing a role's or a worker's resource, such as a worktree, branch or scratch folder, check
`ck role list`, `ck work show ID`, open handoffs (`ck handoff show`) and wake receipts for a
consumer. Close or continue each linked message as
[read and close messages](../reference/messages.md#read-and-close-messages) describes.

### After release

Record the work ID, app, released Git revision, compact outcome and relevant check and delivery IDs
in the [work record](../reference/work-files.md#verification). Retire generated proof files, logs, screenshots,
input snapshots and build outputs once their current use ends. Keep published distribution
assets, required recovery copies and payloads with a current consumer, open decision or hold, each
with its owner, reason and release boundary.
