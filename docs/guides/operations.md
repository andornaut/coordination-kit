# Operations

Run these from the primary checkout with the [CLI helper](getting-started.md#define-the-cli-helper).
[Commands](../reference/commands.md) gives each command's syntax and output.

## Check what needs attention

| Question                                   | Command           | Reports                                                                                   |
| ------------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------- |
| What is waiting on a person or a role?     | `ck status`       | Pending questions, unread messages with their wake evidence, active holds, stale channels |
| Which work items are open?                 | `ck work list`    | Open items with their milestones                                                          |
| What is the state of one item?             | `ck work show ID` | Owner, state, candidate and evidence                                                      |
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
three failed wakes, or guarded wakes other than for the recipient's own question, hold or a wake
pause, the watchdog sends one
[wake failure report](../reference/store.md#wake-failure-reports) to the default role of the app at
`.`. [Wakes](../reference/store.md#wakes) lists every guard and outcome.

## Pause wakes

`ck wake pause` waits for wakes in progress, then withholds new ones across the workspace.
Messages are still stored and inboxes stay readable. `ck wake resume` restarts wakes and
`ck status` reports the pause as `wakes.paused`; see [workspace wake pause](../reference/store.md#workspace-wake-pause).

## Move roles between harnesses

A [handoff](../reference/store.md#handoffs) moves roles from Claude to Codex or back:

1. `ck handoff open --harness HARNESS [ADDRESS...]`.
2. Each role runs `ck handoff ready` from its source session, which holds the role.
3. A new session on the target harness runs `ck role join ADDRESS` for each role.
4. `ck handoff send ID`, then `ck handoff complete ID` once every role has a target session.

`ck handoff cancel ID` keeps every role on its source harness. No checkpoint moves with a role.
Before `handoff ready`, the source records each blocker with `ck work block ID --reason TEXT` and
sends one message to its own address with its next action and the inbox IDs that matter
(`ck msg send --to ADDRESS --body-file FILE`) and leaves it open. The target collects that
message with `ck msg inbox` and rebuilds the rest from `git worktree list`, `ck work list` and
`ck status ADDRESS`.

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

## Fix the skill layout

`role join` installs the managed skills only into the
[project skill layout](getting-started.md#link-the-project-skills): `.agents/skills/` with the
link `.claude/skills` to `../.agents/skills`. It refuses any other layout with
`skills-layout-invalid` and leaves the role unjoined. The
[store rewrite](#rewrite-the-store-for-coordination-kit-21) fixes the layout of the root and each
app checkout:

- It removes Coordination Kit's sync manifests (`.coordination-kit.json`), its managed and retired
  skills in `.claude/skills` and `.codex/skills`, and its retired skills in `.agents/skills`.
- It moves every other entry of a `.claude/skills` folder into `.agents/skills`, drops one identical
  to the shared entry of the same name and links into `.agents/skills`, then replaces the folder
  with the link.
- In `.codex/skills` it removes links into `.claude/skills` or `.agents/skills`, moves skill
  folders into `.agents/skills` by the same rule, and removes `.codex/skills` and `.codex/` once
  empty. Other entries stay and are listed under `kept`.

It refuses, naming the paths, a skill that differs from the shared one of the same name, a
`.claude/skills` link to another target and a `.claude/skills` or `.agents/skills` that is not a
folder. It never edits `.gitignore` or commits: commit the result in each checkout, then run
`role join` again.

## Back up and verify the store

The state directory `.coordination-kit/` is ignored by Git, so back it up separately from the
repository. `ck store rebuild` verifies the event hash chain and replays every projection from the
events.

## Prune the store

[`store prune`](../reference/commands.md#store-prune) is the only command that shrinks the store.
Setup and everyday coordination do not need it. `ck store prune` holds the writer lock while it
writes a fresh journal of the events that still carry live state and swaps it in. Open messages,
outstanding wakes, each role's latest session, open work records and the finish of each finished
item, and every question, decision, hold, handoff and rename stay. Closed messages, settled wakes,
earlier sessions and the other events of finished work go. Writers that meet the lock wait, then
retry on the transient `journal-busy`. An interrupted prune leaves the old or the new journal
whole; the next command finishes or discards the swap.

## Rewrite the store for Coordination Kit 21

A store whose state directory holds `coordination-authority.json` needs a one-time rewrite before
Coordination Kit 21 opens it; until then every command that opens the store refuses with
`store-migration-required`. The rewrite runs once, in an offline window:

1. With the installed release still in place, close or convert each open proposed item that has no
   work file (`ck work cancel` or `ck work file --write`).
2. Stop every session, runner and wake channel server of the root.
3. Back up `.coordination-kit/` outside the checkout.
4. Install Coordination Kit 21 and update the configuration to it (for example `briefRoot` becomes
   `instructionsRoot`).
5. Run the rewrite from a Coordination Kit 21 source checkout:

   ```sh
   node scripts/migrations/coordination-kit-21.ts --root ROOT
   ```

   It writes the events of open records (pending questions, open messages, active holds, open work
   records and the finish of each finished item, sessions, handoffs, renames and decisions) into a
   fresh journal and swaps it in. A finish without a released commit gets the item's last
   `verified` or `merged` stage commit. It removes the registry fields Coordination Kit 21 refuses,
   the rebind and authority files and the Codex wake receipts, and
   [fixes the skill layout](#fix-the-skill-layout). It prints
   `{schema, migrated, events, registry, skills, wakeReceipts}`, where `skills` is
   `{removed, moved, linked, kept}` with absolute paths (`moved` holds `{from, to}`). Before it
   changes anything it checks every checkout and the journal; it refuses with exit 3, writing
   nothing, and names each problem: a configuration Coordination Kit 21 refuses, an open proposed
   item without a work file, an active imported or policy hold, an unknown event kind, or a skill
   layout it cannot fix.

6. Run `ck store rebuild`, then `ck role join` in each role's session, which installs the managed
   skills in `.agents/skills`.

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
