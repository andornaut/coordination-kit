# Operations

Run these from the primary checkout with the [CLI helper](getting-started.md#define-the-cli-helper).
[Commands](../reference/commands.md) gives each command's syntax and output.

## Check what needs attention

| Question                                   | Command           | Reports                                                                                   |
| ------------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------- |
| What is waiting on a person or a role?     | `ck status`       | Pending questions, unread messages with their wake evidence, active holds, stale channels |
| Which work items are open?                 | `ck work list`    | Open items with their milestones                                                          |
| What is the state of one item?             | `ck work show ID` | Owner, state, candidate and evidence                                                      |
| What happened to one message and its wake? | `ck msg peek ID`  | The message, its first wake and its latest outcome, reason, blocker and next action       |

A role collects its own messages with `ck msg inbox` and closes or transfers each one once
handled; see [read and close messages](../reference/messages.md#read-and-close-messages).

## Recover a wake

A wake only prompts a recipient: the message stays in its inbox whatever the outcome, and the
recipient can run `ck msg inbox` at any time. Read the outcome with `ck msg peek ID`.

| Reason                                                     | Action                                                                                         |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `recipient-question-pending`, `recipient-hold-active`      | None: the wake follows when the question is answered or cancelled, or the hold is released.    |
| `recipient-unbound`                                        | Run `ck join ADDRESS` in the role's session.                                                   |
| `workspace-wake-paused`                                    | Run `ck wake resume` when wakes should start again.                                            |
| `channel-server-stale`                                     | Reconnect the channel with `/mcp`, or restart the Claude session.                              |
| `codex-replacement-missing`, `codex-replacement-ambiguous` | The bound Codex thread is archived: run `ck join ADDRESS --replace` in the role's new session. |

An `accepted` wake stays outstanding until the recipient reads its inbox. Further originals from
the senders it covers coalesce into it; an original from any other sender gets a new wake. After
three failed wakes, or guarded wakes other than for the recipient's own question, hold or a wake
pause, the watchdog sends one
[wake failure report](../reference/store.md#wake-failure-reports) to the default role of the app at
`.`. [Wakes](../reference/store.md#wakes) lists every guard and outcome.

## Pause wakes

`ck wake pause` waits for wakes in progress, then withholds new ones across the workspace.
Messages are still stored and inboxes stay readable. `ck wake resume` restarts wakes and
`ck wake status` reports the pause; see [workspace wake pause](../reference/store.md#workspace-wake-pause).

## Move roles between harnesses

A [handoff](../reference/store.md#handoffs) moves roles from Claude to Codex or back:

1. `ck handoff open HARNESS [ADDRESS...]`.
2. Each role runs `ck handoff ready` from its source session, which holds the role.
3. A new session on the target harness runs `ck join ADDRESS` for each role.
4. `ck handoff send ID`, then `ck handoff complete ID` once every role has a target session.

`ck handoff cancel ID` keeps every role on its source harness.

## Rename an app or a role

[`rename`](../reference/commands.md#rename) renames an app, `ck rename OLD NEW`, or one role of an
app, `ck rename APP/OLD APP/NEW`. Run it as the operator or from a session of that app, with no
open handoff for the renamed roles. Commit `coordination-kit.json` and the work files whose `owner`
it rewrote, then update the scripts, briefs and other kits' configuration that name the former ID:
it no longer addresses anything. Bound sessions keep their bindings under the new name, and their
history reads under it.

To rename the workspace coordinator, the app at `.`, rename its app. It keeps receiving
[wake failure reports](../reference/configuration.md#wake-failure-reports):

1. Finish or cancel any open handoff of the coordinator.
2. From the coordinator's session, or a plain shell, run `ck rename game-coordinator games-workspace`.
   It renames the app in `coordination-kit.json`, records the rename in the store, renames the
   registry key with its bindings, moves `.coordination-kit/handoffs/game-coordinator/` and
   rewrites the work files owned by `game-coordinator`.
3. Commit `coordination-kit.json` and the rewritten work files.
4. Run `ck join` in the coordinator's session: it prints the new role. Messages, questions,
   holds and work recorded as `game-coordinator` read as `games-workspace`.

## Migrate before Coordination Kit 21

Coordination Kit 21 refuses `renamed` and reads a global reviewer skill only by its name. Before
adopting it, run [`migrate`](../reference/commands.md#migrate) once on the current release:

1. Back up the state directory and finish or cancel open handoffs.
2. Run `ck migrate` as the operator or from the coordinator's session. It applies each
   [renamed](../reference/configuration.md#renamed) entry through the same rewrite as `rename`,
   removes `renamed` and turns each `"skill": "global:NAME"` into `"skill": "NAME"`.
3. Review and commit the changed `coordination-kit.json` files and work files, in the workspace and
   in each app checkout the output lists.
4. Run `ck migrate` again: it reports `changed: false`.

## Back up and verify the store

The state directory `.coordination-kit/` is ignored by Git, so back it up separately from the
repository. `ck store rebuild` verifies the event hash chain and replays every projection from the
events.

## Prune closed message history

[`store prune`](../reference/commands.md#store-prune) is the only command that shrinks the store.
Setup and everyday coordination do not need it.

1. At a quiet boundary, run `ck store prune` with the options you need. The preview reads the
   journal, replays the reduced checkpoint in memory and reports the head, active-state
   verification, eligible counts, the plan digest and the peak storage estimate. It creates no
   files. A write that lands during its read refuses it with `checkpoint-source-head-changed`;
   run it again.
2. Review the scope and storage figures.
3. Run `ck store prune --apply --plan-sha256 SHA256` with the same options. A plan that changed
   since the preview, such as after a later write, is `history-prune-plan-changed`: preview again.
4. If the apply is interrupted, rerun the same command. Until it finishes, the preview reports
   the interrupted plan. Once selection is committed, retirement can resume after new writes.

The plan digest, a custody digest, the registry lock, the storage budget and intent and receipt
files guard the apply. It fences the old writer, writes the selected checkpoint and a compact
receipt, and removes verified eligible history files. Pending questions and holds, current
deduplication keys, open originals and the bodies that live work references stay in the selected
journal.

## Clear an external state root

While `.coordination-kit/work-protocol.json` names an external state root, every command that
reads the state refuses with `external-state-root`. To clear it:

1. Stop every writer.
2. Move that root's Coordination Kit entries (`wake/`, `channel/`, `artifacts/`,
   `review-deliver/`, `checkout-rebind-ID.json`, `coordination.db` and its sidecars) into
   `.coordination-kit/` under the same names. Stop if one already exists there.
3. Delete `work-protocol.json`.
4. Run `ck store rebuild`.

## Clean up temporary artifacts

Record a verified reference in the existing work item or message when consumers can resolve it for
as long as needed, such as a commit and path, a published asset and checksum, or an evidence
record. Verify the match and consumer access before releasing a copy.

Keep a disposable payload only for a current need that a reference cannot serve. Each payload has
one owner, linked to its work or operation, with its consumer, purpose and release boundary visible
there. When the last consumer releases it, verify that no live work, hold, job or handoff still
needs it, keep the small durable evidence that verifies the result, then let the owner remove the
exact payload. The owner stays responsible until that release.

### After shipment

Record the work ID, app, shipped Git revision, compact outcome and relevant check and delivery IDs
in the [work record](../reference/work-files.md#verification). Retire generated proof files, logs, screenshots,
input snapshots and build outputs once their current use ends. Keep published distribution
assets, required recovery copies and payloads with a current consumer, open decision or hold, each
with its owner, reason and release boundary.
