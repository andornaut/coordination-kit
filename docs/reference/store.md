# Coordination store

The coordination store behind the `msg`, `work`, `graph`, `question`, `hold`, `decision`,
`session` and `handoff` commands: its schema, the library API, the writer fence, wakes, questions, holds and decisions,
work records, the decision graph and imported requests.

## Everyday operations

- [Read or close a message](#message-lifecycle).
- [Check wake outcomes and inbox fallback](#wakes).
- [Record questions, holds and decisions](#questions-holds-and-decisions).
- [Track work and record evidence](#work-records).

Workspace operators can [prune closed message history](#prune-closed-message-history-without-a-copy)
when maintaining an established journal. Setup and everyday coordination do not require it.

## Location and settings

The append-only filesystem journal is authoritative. Standalone projects and canonical
shared workspaces keep one journal at `.coordination-kit/coordination/` in the primary
checkout. Existing shared installations selected by `config.json` keep using
`var/coordination/` until the [in-place layout migration](../guides/upgrading.md#migrate-an-existing-workspace).
Read-only commands leave a fresh checkout untouched. The first successful write records an
authority receipt and its source-fence witness.

An already activated filesystem store reuses its journal and existing authority receipt.
If a legacy database or sidecar exists without active file authority, the store refuses to
initialize with `file-authority-legacy-state`.
See the [filesystem authority requirements](../guides/upgrading.md#filesystem-authority).
Wake endpoints and artifacts use the existing [state root](configuration.md#state).
The JavaScript query indexes are rebuilt in memory from committed events.

## Filesystem layout

The following example shows filesystem records for Archie. Sequence numbers and
record IDs are illustrative. Subdirectories appear as records are written.

```text
.coordination-kit/coordination/
├── journal/
│   ├── writer.lock
│   ├── batches/0000000000000001.json
│   └── keys/<event-key-sha256>.json
├── roles/
│   ├── archies-dog-walks%2Fart/
│   │   └── messages/originals/<message-id>.json
│   └── archies-dog-walks%2Ftech/
│       ├── messages/dispositions/<message-id>/42.json
│       ├── questions/<question-id>/43.json
│       ├── holds/<hold-id>/44.json
│       └── workers/<verified-worker-id>/work/archies-dog-walks/<work-id>/45.json
├── coordinator/
│   ├── holds/<policy-hold-id>/46.json
│   ├── compaction-policies/<policy-id>/51.json
│   ├── handoffs/<handoff-id>/47.json
│   ├── delivery/48.json
│   └── reviews/49.json
└── legacy/quarantine/50.json
```

| Path                                   | Meaning                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source-fence.json`                    | The witness for the sibling `coordination-authority.json` authority receipt.                                                                                                   |
| `journal/batches/<first-seq>.json`     | Immutable commit manifest with the event range, hash chain and exact companion path digests. The filename is the first sequence padded to 16 decimal digits.                   |
| `journal/keys/`, `journal/writer.lock` | Per-event idempotency index and bounded journal writer lock. A pending transaction may leave prepare or staging files in `journal/` for recovery.                              |
| `roles/<encoded-role>/messages/`       | Sender-owned originals and separate recipient-owned dispositions by exact message ID and event sequence. `%2F` encodes a slash in a game role key.                             |
| `roles/<encoded-role>/`                | Per-role inbox reads and wakes, sessions, work, requests, questions, decisions and holds. Verified worker work records can use a child namespace under the actual parent role. |
| `coordinator/`                         | Handoff records and historical policy holds, compaction policies and runner and review evidence.                                                                               |
| `legacy/quarantine/`                   | Events or event parts whose ownership or scope could not be verified. They stay available as evidence with their reason.                                                       |

Preserve any existing authority receipt, qualification and source-fence records when upgrading.
A companion path carries authority only when a committed batch names its exact digest. The next
writer recovers uncommitted preparation. Use the CLI to read and change coordination state.
Keep the journal, companion records and authority metadata out of Git, and retain independent
backups outside the checkout. See [configuration and Git boundaries](configuration.md#state).

## Temporary artifacts

Record a verified reference in the existing work, task, or message when consumers can resolve
it for as long as needed. Examples include a commit and path, a published asset and checksum,
or an existing evidence record. Verify the match and consumer access before releasing a copy.

Keep a disposable payload only for a current need that a reference cannot serve. Each payload
has one owner, linked to its existing work, task, or operation, with its consumer, purpose and
release boundary visible there. When the last consumer releases it, verify that no live work,
hold, job, handoff, or other dependency still needs it, preserve the small durable evidence
needed to verify the result, then let the owner remove the exact payload. The owner remains
responsible until that release, including after the linked work closes.

### After shipment

Record the work ID, repository, exact shipped Git revision, compact outcome, and relevant
check and delivery IDs in the [work record](work-files.md#verification). Use the shipped
source to trace the change. Retire generated proof files, logs, screenshots, input snapshots,
and build outputs once their current use ends. Historical proof bundles need no byte-for-byte
reconstruction. Keep published distribution assets, required recovery copies, and payloads
with a current consumer, open decision, or explicit hold. Record the owner, reason, and
release boundary for each retained payload. Live operational data follows its own controls,
including the [wake receipt retirement rules](#wakes).

## Transferring an unresolved message

The addressed recipient's `msg done` records collection for the exact
original in the same transaction if closure comes before an inbox pull. Other uncollected originals keep their delivery and
wake state. Retrying a terminal disposition does not create a new receipt.
A worker-attributed disposition uses an existing collection from the bound
role owner.
Exact disposition collection has its own event. A role address can record
collection without claiming native provenance.

Use `msg transfer ID --to TARGET --evidence REF` once the recipient has collected the original
and the remaining action has a canonical home. A target is open and
started work (`work:REPOSITORY:WORK_ID`), an owner-recorded pending decision
(`question:ID`), or an open successor (`message:ID`) that links to
the original. The transfer records the destination, owner and evidence in
the same close event. An identical retry remains a no-op after closure.

When the destination belongs to another role, collect that role's
acceptance addressed from the destination owner to the original recipient. The acceptance
links the original with `message=ID` and the target with its exact link kind
and reference, and marks `event-kind=message-transfer-accepted`. Supply its
ID with `--acceptance`. An unresolved original stays open until the recipient
closes or transfers it.

## Prune closed message history without a copy

`store history prune` is the only way to shrink the store. Use it for routine pruning in a
file-backed workspace. Preview reads the selected journal and replays the reduced checkpoint
in memory. It reports the current head, active-state verification, eligible counts, proposed
retirement digest and peak storage estimate. It creates no files.

The storage check counts allocated blocks across the coordinator's runtime and
handoff paths, the external state root, the runner state and the journal. Add
`--account-path ABSOLUTE_PATH` for each workspace bookkeeping location outside
those roots, including any existing temporary copies. The check includes the
checkpoint and transaction metadata that can exist before old files are removed.
An operation can proceed only if its staging fits below the 10 GB bookkeeping
ceiling and on the filesystem that holds the journal.

Pass `--target-bytes BYTES` to measure progress toward a one-time target for the
same accounted roots. For 1 GB, use `1000000000`. Preview subtracts verified
single-link retirement files and adds the retained checkpoint and metadata allowance.
It reports whether the plan reduces allocated storage and reaches the target.
The target is informational. Peak staging and free-space admission still govern
apply, and an already selected prune can finish under its original plan.

Use `--retire-projections` to include derived files in the retired source generations.
The plan qualifies only recognized role and coordinator projections that match the
complete event or a reproducible inbox or message projection from the verified replacement
checkpoint. Files named by journal evidence,
files with extra provenance, and unknown or altered files stay in place. Apply retains
the authority fences and leaves independent restores and runner cursors untouched.
Before applying, verify that no pinned restore, archive receipt, or direct consumer
requires those projections or the pre-selection ancestry.

Adopt a checkpoint schema 4 reader on every affected path and drain affected
writers and delivery observers before applying. Run the preview, review its
scope and storage figures, then use
`store history prune --apply --plan-sha256 SHA256` with the same accounting paths and
measurement options. The pinned plan digest, the custody digest, the registry lock, the
storage budget and the intent and receipt files guard the apply. A digest that no longer
matches the current plan, or a recorded intent for a different plan, refuses with
`history-prune-plan-changed`. Apply verifies the head, registry and delivery cursor
snapshot before selection. A file-change refusal identifies the failed check and the first 16
hex digits of the SHA-256 of its journal-relative path. A new batch beyond the captured live
head makes the preview stale. Capture a fresh preview at a quiet boundary. The command keeps
the runner cursors in place, fences the old writer and removes verified eligible history files.
It writes the selected checkpoint, a temporary path-and-digest inventory for recovery and a
compact result receipt.

If interrupted, rerun apply with the exact plan and accounting paths.
Once selection is committed, retirement can resume even if the new journal has
accepted writes. Hold or question state, current deduplication, unresolved
originals and the exact bodies referenced by live work remain in the
selected journal. The recorded keys for attempted review wakes survive.
Unknown files and copies outside the verified allowlist stay
under their current owners.

## Schema

The committed journal is append-only.

| Field      | Content                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `seq`      | 1, 2, 3, ... in commit order.                                                                             |
| `key`      | Unique idempotency key, one per command (`msg.sent:<id>`, `msg.closed:<id>`, `msg.imported:<id>`, ...).   |
| `kind`     | Dotted lower-case kind, such as `msg.sent`.                                                               |
| `actor`    | The role address, native conversation ID if recorded, and optional worker attribution.                    |
| `at`       | ISO 8601 UTC time of the write.                                                                           |
| `payload`  | The canonical JSON payload: keys sorted at every depth, no whitespace.                                    |
| `prevHash` | The previous event's `hash`; 64 zeros for seq 1.                                                          |
| `hash`     | sha256 of `prevHash`, a newline and the canonical JSON of `{actor, at, key, kind, payload, schema, seq}`. |

In-memory projection maps derived from committed events:

- `messages`: one row per message with its sender, recipient, intent, body, `body_sha256`, links,
  state (`sent`, `delivered`, `handled` or `superseded`), `unconfirmed`, delivery and
  close times, work ID, superseding ID, evidence and legacy provenance. Historical
  `msg.retained` events and retained imports replay as `delivered`. Look up messages by recipient, sender or ID.
  A body removed from an earlier reduced checkpoint reads as `bodyExpired: true`.
- `wake_state`: per recipient, `pending` (a send since its last pull) and the `outstanding` wake.
- `wake_failures`: per recipient, the sequence of its last `inbox.read` (`read_seq`, 0 before
  any), the count of guarded and failed wakes since then and the latest 20 of their IDs.
- `wakes`: the wake log, one row per claimed or guarded wake with its harness, conversation,
  count, outcome and detail.

Historical runner events and review briefs replay into these maps. Nothing writes new ones.

- `bus_events`: one row per runner event, unique per (game, type, key), indexed by (game, sha).
- `bus_completes`: one row per (game, sha) COMPLETE with its source, message ID and work IDs.
- `bus_work`: each work ID once per game, with the commit whose COMPLETE first listed it.
- `review_briefs`: one row per (game, slot) stored review brief with its recipient and message ID.

- `work`: one row per (repository, work ID) with its owner, state, parent, start, ready and finish
  times and open block ([work records](#work-records)). A record's finish status and successors
  are read from its `work.finished` event.
- `work_evidence`: one row per stage record: stage, commit, reference, source and actor.
- `work_retained`: one row per retained item of a work item: owner, reason and next boundary.
- `questions`: one row per question with its owning role, title, work ID, options, state
  (`pending`, `answered` or `cancelled`), opening and closing times, the answering decision and
  the cancellation reason.
- `question_answers`: the exact answer, its recording sequence, its work item (null until
  supplied) and its Markdown projection status.
- `decisions`: one row per decision, `{id, work, n, question, by, at, role, supersedes, text}`,
  unique per `(work, n)`, where `id` is `<work>/D<n>` and `supersedes` is `<work>/D<k>` or null.
- `requests`: one row per [imported request](#requests) with its owner, kind, summary, ledger
  state, question status, source, named work IDs, reason, required owner and close.
- `compaction_policies`: historical rows replayed from journaled policy events.
- `holds`: one row per hold with its owning role (null for an imported hold without one), scope,
  covered work items, source, ledger state, reason, state (`active` or `released`) and times.
  Historical user policy holds replay here as ordinary holds with `source: user-policy`.
- `sessions`: the latest `session.started` per role: harness, native ID, CLI version and time.
  Historical rows retain their recorded `cwd`. New rows project it as `null`.
- `handoffs`: one row per handoff with its scope, from and to harness, state and opening and update
  times; `handoff_roles` holds each role's source harness and ready and active times.

Event kinds: `msg.sent`, `msg.imported`, `inbox.read`, `msg.closed`, `msg.retained`,
`wake.claimed`, `wake.completed`, `wake.guarded`, `wake.rearmed`, `bus.event`, `bus.complete`,
`review.brief`, `store.cutover`, `work.started`, `work.evidence`, `work.blocked`,
`work.unblocked`, `work.ready`, `work.finished`, `work.retained`, `question.opened`,
`question.answer-recorded`, `question.answer-work`, `question.answered`, `question.projection`,
`question.cancelled`,
`hold.set`, `hold.released`, `hold.imported`, `hold.policy-set`, `hold.policy-released`,
`compaction.policy-set`, `compaction.policy-revoked`, `request.imported`, `request.closed`,
`store.retired`, `session.started`, `handoff.opened`, `handoff.ready`, `handoff.state` and
`handoff.active`. Coordination Kit no longer writes `wake.rearmed`, `bus.event`,
`bus.complete`, `review.brief`, `store.cutover`, `hold.imported`, `hold.policy-set`,
`hold.policy-released`, `compaction.policy-set`, `compaction.policy-revoked`,
`request.imported`, `request.closed` or `store.retired`; historical events of these kinds
still replay and validate. A kind with no projection is still stored and chained, so a
later projection can read it on its next rebuild. A journal may also hold `reminder.claimed`,
`reminder.settled`, `notice.consumed` and `notice.released` from the retired reminder ledger and
native notice proofs, and generated coordinator attention as ordinary messages. They replay
without error: a notice ends the exact outstanding wake it names, an attention message closed with
`attention-source-cleared` keeps no delivery time, and the reminder kinds project nothing.

Reconstructing reminder files uses the recorded actor. Both reminder kinds retain
their coordinator records under `coordinator/reminders/<id>/<seq>.json` for the historical
`game-coordinator` actor, including a null native ID, even after that role leaves the
registry. A different or missing role retains the `coordinator-actor-unverified`
quarantine disposition. A new registry name cannot confer historical authority.

`store rebuild` verifies the selected checkpoint and tail, or the full journal hash chain, and
replays the committed events into fresh in-memory maps. `Store.verify()` checks the same history.

## Message lifecycle

1. `msg send` commits the original (ID, sender, recipient, intent, body, body hash, links) as
   `msg.sent` and marks the recipient wake-pending. Nothing native happens before that commit.
2. It then attempts at most one wake (below). The wake outcome never changes message state.
3. The recipient's own `msg inbox` records every listed `sent` message as `delivered` in one
   `inbox.read` event, which also clears its pending and outstanding wake. A read with nothing
   new and no wake state writes nothing. It prints every open message with its body.
4. The message stays open until the recipient records one disposition with `msg done ID`
   (`handled`, or `superseded` with `--superseded-by`) or `msg transfer ID`. A close of a message
   still `sent` also sets its delivery time, since the recipient acted on it.

`msg done` accepts repeatable `--evidence REF` links. `msg status ID` exposes the evidence
alongside the disposition. `msg peek` reads the open messages, or one message by ID, without
recording anything.

Only the recipient can deliver or close its own messages (`not-recipient`). Repeating a
send with the same ID and identical content, or the same close, is a no-op reported with
`duplicate: true`; any other reuse is `id-conflict` or `already-closed`. A send without an ID
gets a fresh UUID. Use `msg send UUID` with the same UUID on every retry.

### Unverified originals

Sender verification describes recorded attribution. A recipient may handle a durable original
without an extra sender decision, including originals stored before this change. Work, delivery
and other actions linked by the message still use their own approvals and evidence.
An imported original can carry `unconfirmed: true` as evidence of uncertain historical
delivery. Transfer still requires an exact collection of the source, a live
destination and any required owner acceptance. The historical flag remains visible.

Use a [linked question](messages.md#record-an-explicit-user-decision) when an
action requires a user decision. The question stores the original message ID
and body digest along with the prompt, choices and answer. Existing
`msg decide` receipts remain visible in the inbox and `msg status`.
Historical declines retain their terminal `handled` state and decision receipt.

`msg send` refuses a body over 1 MiB (`body-too-large`) and a body that matches
a secret shape (`secret-shaped-body`). The shapes favour recall over precision; a refused body
that holds no secret is rephrased:

| Shape             | Matches                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `private-key`     | A PEM or PGP `BEGIN ... PRIVATE KEY` armour line.                                        |
| `github-token`    | `ghp_`, `gho_`, `ghu_`, `ghs_` or `ghr_` and 36 or more alphanumerics; `github_pat_...`. |
| `anthropic-key`   | `sk-ant-` and 20 or more key characters.                                                 |
| `openai-key`      | `sk-`, optionally `proj-` or `svcacct-`, and 32 or more key characters.                  |
| `aws-access-key`  | `AKIA` or `ASIA` and 16 upper-case alphanumerics.                                        |
| `google-api-key`  | `AIza` and 35 key characters.                                                            |
| `slack-token`     | `xoxa-`, `xoxb-`, `xoxe-`, `xoxo-`, `xoxp-`, `xoxr-` or `xoxs-` and 10 or more.          |
| `npm-token`       | `npm_` and 36 alphanumerics.                                                             |
| `jwt`             | Three dot-separated base64url segments, the first two starting `eyJ`.                    |
| `bearer-token`    | `Bearer` followed by 24 or more token characters.                                        |
| `url-credentials` | A URL with a `user:password@` part of 6 or more password characters.                     |

## Writer fence

Exact native writers resolve their current binding. These include work writes,
own question and hold writes, `session start`, `handoff ready` and `handoff active`.
Routine messages accept [role addresses](messages.md#store-messages).
Sends without a selected role or native match can use `[unbound]`. That address carries
queue intent and no native ID or worker attribution. The guarded wake and recipient lifecycle apply.

The caller is the registry role whose effective harness
conversation ID equals the caller's native ID. The native ID is `--native-id ID`, else, for each
role, the variable of that role's effective harness: `CLAUDE_CODE_SESSION_ID` for Claude and
`CODEX_THREAD_ID` for Codex. A Claude ID in `CODEX_THREAD_ID`, or the reverse, binds nothing.

| Refusal               | Cause                                                                           |
| --------------------- | ------------------------------------------------------------------------------- |
| `caller-unidentified` | No `--native-id` and neither variable set.                                      |
| `caller-unbound`      | No role's effective binding equals the native ID.                               |
| `caller-ambiguous`    | More than one role matches, such as both variables set and each binding a role. |
| `invalid-native-id`   | `--native-id` is not a canonical UUID.                                          |

`harness select` rotates the binding, so the fence follows it with no other step. There are no
epochs, claims or enrollment. Every send reads `registry.json` in the selected state directory. The one
exception that writes a binding is `session start`, which may
[rebind a Claude role after /clear](#rebind-after-clear) before the fence admits the caller.

A worker writes under its parent's binding. `--worker NAME` records an attribution beside the
role on the event and the message. It is not verified: any caller bound to the role may name any
worker, so it is a label for reading history, not an identity. A Codex child has its own
`CODEX_THREAD_ID`, which binds no role; see [Codex workers](#codex-workers).

### Dispatch and worker records

Use the existing work ID and owner when dispatching an item. To record a worker's
session or checkout, add `--dispatch SESSION_OR_CHECKOUT` when starting the work.
The note supplies routing context in the work record. Repeating the start with a
different note returns `dispatch-conflict`.
Use the owner record or explicit operator confirmation to route a request to
finish or pause. The owner can start the item, record the worker's result and
check status with the same work ID even when historical spawn details are
unavailable. Preserve any pending question or hold when arranging a pause.

Exact session binding still applies when operating on a native queue. Verify
that affected writers have drained before changing the journal or checkout, and
confirm current authority before transferring ownership.

### Codex workers

Under file authority, a Codex child of a role's bound Codex conversation can start an open
item that the role owns, linked to a parent item, then record that item's `implemented`
evidence and mark it ready. It runs from its own environment, without `--native-id`:

```sh
coordination-kit work start CHILD_ID --parent REPOSITORY:PARENT_ID --worker NAME --root REPO
coordination-kit work evidence CHILD_ID --stage implemented --sha SHA --worker NAME --root REPO
coordination-kit work ready CHILD_ID --worker NAME --root REPO
```

Before these verbs the CLI reads the caller's own `CODEX_THREAD_ID` with `thread/read` on the
[Codex control socket](registry.md#scoped-harness-doctor). The fence admits the caller as the
role when the thread binds no role, the app-server reports it was spawned by exactly one active
Codex role's bound conversation, and the role is not held. The event records the role, the
child's native ID and the `--worker` label; `evidence` and `ready` also require that the same
child started the item. Every other write, including `work finish` and starting an unlinked
item, needs the role's own binding. An explicit `--native-id`, a worker label, a different
parent, a spawn source that names another parent or an unreachable control socket leaves the
caller `caller-unbound`.

## Operator commands

Coordination Kit assumes operators with access to the workspace and its state are authorized.
Operator commands can run outside a registered conversation. Examples include store
maintenance, message status and history with bodies, harness selection, and opening or
advancing a handoff. The workspace registry still resolves target roles and bindings.

Filesystem access and locking, registry revisions, journal writer coordination, holds and
wake guards still apply. Configure filesystem access to the
store and its backups for the people and processes trusted to operate the workspace.

## Wakes

A wake carries no message payload. Both harnesses use the same wording.

> Coordination Kit notice. Collect your durable inbox with
> `coordination-kit msg inbox --role ROLE`. Act now on requests
> already within your authority. Prompt the user only if an action requires their decision.

The role is the only substitution. A wake grants no additional authority.
The store keeps the unread count and exact IDs as internal evidence. One adapter per harness
delivers the notice to the role's current binding:

- Claude: the store writes the role's [wake file](messages.md#wake-files) through `writeWakeFile`,
  which advances `seq` by one. The file is keyed by role, so the channel serving the role
  announces it whichever conversation the role is bound to, including after a
  [rebind after /clear](#rebind-after-clear). Historical selected Claude
  claims retain `channelId` and `sessionHash`. An accepted completion can record
  `claudeSeq`. Notification receipts remain separate.
- Codex: one control-socket `thread/queue/add` through the guarded queue path, with a receipt at
  `wake/codex/<wake-id>.json` beside the store.

Definitive Codex outcomes retain a compact proof in the existing journal. An exact retry
can recover the accepted queue ID or the refusal from that proof after a receipt is removed.
Ordinary Codex claims record `textFormat: "action-v2"`, the notice above. Claims from
releases before 20.0.0 keep `action-v1`, whose notice adds `--include-body` to the inbox
command, and replay with those exact bytes. Replay preserves the original bytes of `neutral`
notices and the original count on older claims without a format. An unknown format cannot
reconstruct a receipt. Every form suppresses another wake for the same role in the native
queue. Older clients cannot reconstruct `action-v2` proofs. Upgrade queue readers before
mixing versions.

A historical `action-address-v2` claim (`action-address-v1` before 20.0.0) keeps the stored
key in `role` and the public notice address in `noticeRole`. Replay reconstructs the action
notice from that address, and existing claims and receipts keep their original bytes.

To preview retirement of one inactive, checkpointed receipt, use
`store history prune --retire-wake-receipt UUID`. Apply the exact plan with the same UUID,
`--apply --plan-sha256 SHA256`, after all affected readers and maintenance writers support
journal proofs. The command verifies the receipt bytes and the selected proof under the existing
UUID lock. It keeps the lock, and a repeated apply against the same selection reports
the file already absent. Journal pruning preserves definitive proofs. Sending, ambiguous
and legacy receipts without a definitive journal proof remain in place.

A wake is attempted only when the recipient is wake-pending, has `sent` messages and has no
outstanding wake for its current binding. Before claiming it, the store checks the registry: an
unregistered, unbound or held recipient (`ownership` not `active`, or `phase` `held` or
`source-held`) gets no wake. Then the store guard (`questionHoldGuard`, the default `storeGuard`
port of `wakeRecipient`) withholds it while the recipient has a pending question or an active
hold with scope `role`, logged `guarded` with `recipient-question-pending` or
`recipient-hold-active`. The wake blocker reports `kind: "hold"` for every hold, including a
replayed user policy hold. Work-scoped holds and role-owned game holds apply at work start.
The guard is checked when claiming a wake and again before native delivery.

For Codex the queue path also checks, on one control connection, that the thread takes direct
input, waits on no question or approval (`state-unavailable` otherwise) and has a completed or
in-progress latest turn, and that no earlier wake for the role is still queued
(`native-notice-already-queued` on a match). An [unverified queue read](messages.md#store-messages)
also withholds the wake. A guard refusal is
logged as `guarded` and leaves nothing outstanding. An identical send returns the original's
recorded evidence without a native attempt.

Pulling the durable inbox clears the outstanding wake on either harness. A `guarded` or `failed`
completion also leaves nothing outstanding, so the next stored original attempts one new wake.
An `accepted` or Codex `ambiguous` wake stays outstanding until the recipient pulls. An original
arriving behind an outstanding wake records `wake.coalesced` with its own ID and the prior wake
reference. A rebind leaves the earlier binding's outstanding wake unmatched, so the next send
wakes the new binding once.

Replay applies the same rule to failed completions recorded by earlier releases, which kept them
outstanding until a pull or a rearm. See [upgrading](../guides/upgrading.md#recover-failed-wakes).

### Wake failure reports

Each guarded or failed wake counts toward its recipient's streak since its last `inbox.read`:
`wake.guarded` events and `wake.completed` with outcome `guarded` or `failed`. When the streak
reaches 3, the store sends one message to the configured coordinator. It names the role, the
wake IDs and the role's unread message IDs, and links them as `wake` and `message` with
`event-kind=wake-failure-report`. The sender is the reserved `coordination-store` system sender,
which no registry role can claim; the report shows `senderVerification: "verified"`. The message ID derives from the role and the `read_seq` of its streak, so later failures
in the same streak store nothing. The role's next inbox read starts a new streak. The store
then attempts one guarded wake to the coordinator.

The coordinator is the [`coordinator`](configuration.md#coordinator) role in
`coordination-kit.json`, resolved through the registry, for workspaces and standalone projects
alike. Without a configured coordinator, or when the registry does not bind it, the store keeps
no report. A role's own failed wakes are never reported to itself.

Pending questions withhold send-time wakes to their owner, including `--intent unblock`
messages. Role holds and native input guards still apply. A wake never answers or
clears a prompt or hold. When the owner answers or cancels its question or releases its hold, the
command attempts one guarded wake. If that wake is deferred and originals are still unread,
the result reports their count under `wake.inboxPending` and names the inbox command to run
at a safe boundary. The hint leaves the messages unread. An answer without a work ID closes
the question too. A refused `question answer` leaves the question pending and adds a `Hint:`
line naming the question and the role whose send-time wakes it still withholds.

Wake claims and refusals record the exact unread original IDs. `message_wakes` is an additive
projection rebuilt from those events. Older events without original IDs yield unknown evidence,
even when the recipient has other wake records. `msg status` and `msg peek` expose reason codes and
safe references without native payloads. Peek leaves delivery and handling to the recipient. Recorded reason codes from earlier wake guards, such as
`decision-marker-absent`, stay readable.

## Workspace wake pause

Workspace Kit uses `setWorkspaceWakePaused(layout, true)` before stopping
workspace frontends. The transition waits for in-flight automatic wakes. While
paused, messages still commit and recipients can read their inbox, but new
automatic wakes are gated. The pause preserves registry bindings and role holds.

After a verified workspace start, use `setWorkspaceWakePaused(layout, false)`.
A Claude channel can then announce its saved wake. Codex input already accepted
before the pause remains in the native queue. Startup inbox collection handles
pending originals.

## Message history

`msg history` prints message events in seq order, metadata only. Use `msg peek ID` for a body.

## Questions, holds and decisions

Each record has a registered owner. Ordinary writes accept `--role ROLE`
or a repository-local `coordination-kit.role` setting. If neither is set, use
available native attribution, the record's owner for an existing question or
hold, or the sole registered role. Select the role explicitly when required
attribution is ambiguous. An explicitly selected role must agree with the
record's owner for updates that act on its behalf. A question record represents a prompt and
its durable answer.

### Questions

- `question open --title TEXT` records a pending question owned by the caller. Without an ID it
  gets the next role-scoped ID `q-<role>-<n>`, with `/` in a game role written as `-`
  (`q-archies-dog-walks-tech-3`), one above the highest such ID in the store. A retry that must
  not open a second question uses `question open Q` with the original ID; repeating it with the same owner, title, work and
  options is a no-op (`duplicate: true`), and any other reuse is `id-conflict`.
- `question answer Q [--work W] --text T [--by user] [--supersedes Dk]` closes the caller's
  pending question and durably records the exact answer in a `question.answer-recorded` event before
  Markdown projection. The recorded work ID is the default. An explicit ID must agree with the
  recorded link (`work-mismatch`). `--by` defaults to `user`.
- With no work ID from `--work`, the question or an earlier answer, the answer is recorded with
  `work: null`. It still closes the question and attempts the owner's guarded wake, but no decision
  is numbered: the output has `decision: null` and `workFile.reason` `question-work-required`.
  `--supersedes` names a decision of one work item, so it needs a work ID (a usage error without
  one).
- `question project Q [--work W]` retries the caller's stored answer without re-entering it.
  For an answer recorded without work, `--work` supplies the item in a `question.answer-work` event,
  then numbers and writes the decision into it. Without `--work` such an answer is
  `question-work-required`. Repeating the same work ID is a no-op, and a different one once the
  answer has a work ID is `work-mismatch`. The answer joins that item's numbering order when its
  work is recorded.
- `question project Q --store-only [--work W]` permanently keeps an already answered,
  linked, unnumbered question in the store. Optional `--work` must match the existing link.
  The original receipt stays intact. The command returns `decision: null` and
  `workFile.status: "store-only"`. It never accesses Markdown or consumes a number.
  Repeating the disposition, projecting again or repeating the exact answer leaves it unchanged.
- For other answers, repeating the same `question answer` retries the writeback, and a repeat that adds `--work`
  to an answer recorded without one supplies the work item as `question project --work` does. A
  different work ID from the recorded one is `work-mismatch`. Both verbs use the active owner
  binding.
- `question cancel Q --reason R` cancels the caller's pending question. Answering or
  cancelling a closed question is a no-op when it repeats the recorded close, else
  `already-closed`. Neither requires native evidence.
- `--depends-on REPOSITORY:WORK_ID` on `question open` fences that exact work item at start, ready
  and finish on either harness. New `question.opened` events record the opener's `harness`.

Reasons and options are single lines with no secret shape. Native prompt titles preserve line
breaks and allow up to 4096 UTF-8 bytes. Decision text also goes into a public work file,
so it is one line of at most 1000 characters with no secret shape,
home-directory path, UUID or this machine's host name (`text-not-public`); the host name is read
at run time and never stored.

<a id="codex-question-recovery"></a>

### Native prompt presentation and recovery

Before presenting a Codex or Claude form in the owning conversation, use `question open` to
record its exact wording, ordered options and every dependent `--depends-on REPOSITORY:WORK_ID`.
Keep the returned question ID with the form. Repeated
`--option LABEL` takes ordered labels. Repeated `--option-json JSON` takes objects with a
`label` and optional `description`. `--work` separately names the decision Markdown target.
The journal records the opening conversation and harness.

- Record an explicit user answer with `question answer ID --text TEXT`. For a native prompt,
  `--by` must be `user`, its default. An accepted request, a default option, a timeout and an
  interrupted or undisplayed form provide no answer. The question stays pending. The owner can
  separately record an explicit cancellation and its reason with `question cancel`.
- When visibility is unknown, check the exact question in its owning conversation. If the
  owner needs to present it again, reuse the same record and options. The CLI records no live
  native request identity. Replay retains a historical Codex identity in `codex.native` and
  `codex.attempt` and on the pending-question wake blocker.

`question list` and session startup expose the recorded question independently of
native prompt visibility. Session startup includes the owning role's unread count. Messages
remain eligible for an explicit recipient inbox pull. Existing guarded native wakes still apply.
Only exact listed work dependencies are fenced at start, ready and finish under the store
transaction. Independent work retains its existing path.
The additional schema-1 question projections rebuild from the same event history.

### Decision lines

Projection reads `docs/work/<W>.md` in the main checkout of the caller's registered worktree's
repository. Once the file is readable, a `question.answered` event assigns a decision number one
above the highest in the store and the work file. An earlier unnumbered answer for the same work
item must be projected or marked store-only first (`decision-predecessor-pending`). A requested `--supersedes` must name
an existing number (`invalid-supersedes`).

```text
- D<n> (<by>, YYYY-MM-DD; answers <Q>[; supersedes D<k>]): <text>
```

The line uses the UTC date of the recorded answer. It is written atomically under `## Decisions`,
replacing a lone `None yet.` or inserting a missing line before the next higher number. The change
is left unstaged. Retrying verifies the exact line and restores a missing one, including after a
previously successful projection. A different line with the same number is preserved and reported
as `decision-line-conflict`.

The answer stays recorded when the worktree, main checkout, work file or Decisions section is
unavailable. In that case the command succeeds with `workFile.status: "failed"` and a reason. An
interruption before the first projection outcome leaves `question.answer.projection.status` at
`pending`. After a successful write or verification the status is `applied`. The numbered
`decision` is `null` until numbering succeeds. A legacy numbered decision can be checked or
repaired using the same command. Existing schema-1 stores acquire the answer projection when
opened by the updated CLI. Use that CLI for a rebuild after recording an answer receipt.

### Store-only upgrade

Before the first disposition, stop and drain every writer, including runners and embedded
CLI copies. Upgrade them together offline, verify the journal and rebuilt question and decision
views, then restart only upgraded writers. No existing receipts need migration. Mixed writers
and downgrades are unsupported. The schema-1 `question.projection` event reserves the
`question.answered:Q` key instead of allocating a decision. History pruning retains the event
and key. Version 13.6.2 can read the event but ignores the disposition when
numbering. The reserved key blocks its writeback with `store_operation_failed` when it tries
to allocate a number. It can still block subsequent answers or record a file failure.

### Holds

Use `hold set H --reason R` with exactly one of `--work WORK_ID`, `--app ID`, or
`--role ROLE`. A role hold is owned by the selected role. App and work holds
use the caller's role by default and accept `--owner ROLE` for explicit attribution.
Repeating the same owner, target, and reason while the hold is active is a no-op.
Reusing the ID in any other case returns `id-conflict`.
`hold release H` releases the caller's own hold, including an imported
`approval-ledger:<id>` hold it owns; a repeated release is a no-op. Holds also gate `work start`
([hold seam](#hold-seam)). Historical `game:G` holds retain their effect and can be released.

Historical user policy holds (`hold.policy-set` events) replay as ordinary holds with
`source: user-policy`. A `role:<role>` policy hold becomes that role's own `role`-scope hold.
An `app:` or `work:<repository>:<id>` policy hold is owned by its issuer. They appear in
`hold list`, and the owner releases one with `hold release ID`.

### Lists

`question list [--role R] [--state pending|answered|cancelled]`, `hold list [--role R]
[--state active|released]` and `decision list [--work W] [--role R]` take no caller and print
`{schema, questions}`, `{schema, holds}` and `{schema, decisions}` in recording order. Tracked
answered questions expose the exact answer and its latest projection outcome. The decision list
contains numbered decisions. An absent store reads as empty.

## Sessions and handoffs

`session start` runs at a role's startup or resume. It resolves the caller through the fence,
appends `session.started` with the role, harness, native ID and CLI version, and prints the
role, harness and bound conversation, the registry revision, phase and ownership, the checkpoint
`handoffs/<role key>/current.md` under the selected state directory (in a legacy `games`
layout, `handoffs/<scope>/current.md` with scope `games/<game>/<role>`, `kits/<kit>` or
`game-coordinator`),
counts of pending questions, active holds and open inbox messages (`sent` and `delivered`),
and each open handoff that includes the role. A role whose phase is `held` or `source-held` is
refused `session-held` with the phase; an unbound caller gets the fence refusal unless the
rebind below applies. Repeating it appends another event.

The immediate result still includes `session.cwd`. New events omit the working directory.

### Rebind after /clear

A Claude `/clear` starts a new conversation ID, which the fence refuses as `caller-unbound`.
After `/clear`, a Claude role runs `session start` before any other store verb.
`session start` then rebinds the role, and only when every condition holds:

- No `--native-id` was given, and `CLAUDE_CODE_SESSION_ID` is a canonical UUID.
- Exactly one transcript `<projects>/*/<id>.jsonl` exists, where `<projects>` is
  `$CLAUDE_CONFIG_DIR/projects`, or `$HOME/.claude/projects` without that variable.
- The transcript header (records before the first `user` or `assistant` record, within 64 KiB)
  holds exactly one `derived-from` record whose `sessionId` is the caller and whose single
  `sessions` entry has `type` `claude_code_session`, `via` `clear` and a valid `id`. Fork and
  resume lineage do not count.
- That `id` is the effective Claude conversation of exactly one role whose effective harness is
  Claude. The role's phase is not `held` or `source-held` (`session-held`), and no open handoff
  includes it.

The rebind writes `roles.<role>.conversations.claude` under the registry revision `session start`
read; a changed revision refuses `rotation-conflict`. The session then starts with the new
binding, and its output adds `rotation` with the old ID (`from`) and the new registry `revision`.
Any other failed condition keeps `caller-unbound`. The registry revision and that output are the
record of the rebind; `session.started` keeps its existing payload. Codex callers and every other
verb are unchanged.

A handoff moves a scope of roles from their current harness to `--to`.
The operator opens the handoff and records its state transitions. Each participating role records
its own readiness and activation.

| Command                      | Caller                    | From state                      | To state    | Requires                                  |
| ---------------------------- | ------------------------- | ------------------------------- | ----------- | ----------------------------------------- |
| `handoff open --role ...`    | Operator                  | none                            | `preparing` | No open handoff covering any role.        |
| `handoff ready`              | each role, source binding | `preparing`                     | unchanged   | Sets the hold `handoff-<id>-<role>`.      |
| `handoff state ID prepared`  | Operator                  | `preparing`                     | `prepared`  | Every role ready (`handoff-not-ready`).   |
| `handoff state ID sent`      | Operator                  | `prepared`                      | `sent`      |                                           |
| `handoff active`             | each role, target binding | `sent`                          | unchanged   | Releases the role's handoff hold.         |
| `handoff state ID completed` | Operator                  | `sent`                          | `completed` | Every role active (`handoff-not-active`). |
| `handoff state ID cancelled` | Operator                  | `preparing`, `prepared`, `sent` | `cancelled` | Releases every handoff hold still active. |

- Repeat `--role ROLE` for each selected role, or use `--role all` alone for every
  registered role still on another harness. A named role already on the target
  returns `already-on-target`. The default ID is `h-<n>`. Repeating `open` with
  the same ID, scope and target, `ready`, `active` or the current state is a no-op; any other
  order is `invalid-transition`, `handoff-not-preparing` or `handoff-not-sent`.
- `handoff ready` and `handoff active` accept an ID or use the caller's open handoff; a role outside it
  is `not-in-handoff`. `ready` requires the caller's effective harness to be the role's source
  (`not-source`) and `active` the target (`not-target`).
- The handoff hold is a `role` hold owned by the role, so the [wake guard](#wakes) withholds wakes
  while the role sits ready and idle on its source harness. Once `harness select` binds the role on
  the handoff's target harness, the guard skips that hold, so the target session can be woken to
  run `handoff active`. The role's `handoff active` or the operator's `cancelled` releases it,
  then attempts one guarded wake.
- Order to complete: after `sent`, the operator runs `harness select`
  for the scope, then each target session runs `session start` and `handoff active`, then the operator sets
  `completed`. The fence admits a target session only after select, which also fences out the
  source sessions (`caller-unbound`).
- `handoff show [ID]` prints the handoff, else the latest, with per-role ready and active
  times and its holds.

## Work records

Owner, scope, criteria and decisions stay in `docs/work/<id>.md` on the repository's
`main`; the store holds each item's live progress, keyed by (repository, work ID). The repository
is the registered repository that holds `--repository-root` or `--root` (default: the working directory), named as
[`status`](commands.md#status) names it: the game or kit ID, `game-coordinator`, or the directory
name. The coordinator comes from `--coordinator-root`, else `COORDINATION_KIT_ROOT`, else `DELIVERY_KIT_ROOT`
(`coordinator-unset` otherwise).

The owner of an item is its front-matter `owner`, which must be one of the repository's roles;
else the repository's only role; else, in a game, the role named by the item's `design` area
(`<game>/<area>`), then the game's Tech role. Ordinary writes use that owner
for attribution (`owner-unresolved` when no owner applies). An explicit
native or worker claim must match the owner. The work file is read from the
local `refs/heads/main` (`work-file-missing` when absent).

| Verb                                                                           | Event            | Rule                                                                                                                                                                    |
| ------------------------------------------------------------------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work start ID [--parent REPOSITORY:WORK_ID] [--dispatch SESSION_OR_CHECKOUT]` | `work.started`   | `status: proposed` or `approved` on `main` (`work-not-open`), no open hold covers the item (`work-held`). A repeat is a duplicate; another parent is `parent-conflict`. |
| `work evidence ID --stage STAGE --sha SHA [--ref REF]`                         | `work.evidence`  | `proposed`, `approved` or `done` on `main` (`work-not-open`). The same stage, commit and reference record once. Allowed after finish, since acceptance stages continue. |
| `work block ID --reason TEXT [--owner ROLE]`                                   | `work.blocked`   | Not finished. `--owner` names the registered role that can clear it. The same open block again is a duplicate.                                                          |
| `work unblock ID`                                                              | `work.unblocked` | Clears the open block; none open is a duplicate.                                                                                                                        |
| `work ready ID`                                                                | `work.ready`     | Started (`work-not-started`), not blocked (`work-blocked`), not finished.                                                                                               |
| `work finish ID`                                                               | `work.finished`  | Closes open work as done once shipment is verified when required. See [finish](#finish).                                                                                |

Stages are `implemented`, `merged`, `verified`, `published` and `deployed`; a SHA is 7 to 64
lower-case hex digits (upper case is folded). Reasons and references are one line of at most
2000 (references 512) characters and are refused when secret-shaped (`secret-shaped-text`).

`--parent` links a cross-role child request to its parent item in another repository, which must
be registered (`repository-unregistered`) and hold the parent's work file on its `main`
(`parent-missing`). The child stays owned by its own role.

A new block with a named role addresses a notice to the role that can clear it. A child becoming
ready addresses its parent work's registered owner. The transition and its notice commit
together. Its [guarded wake](#wakes) uses the existing inbox and coalesces with an outstanding
notice. The message carries a work reference so the recipient can read the current record for
details. An unchanged transition writes nothing. A notice whose action has ended stays readable
in the inbox, and wake planning skips it.

### Finish

The owner runs `work finish ID` once to record open (proposed or approved) work as done, using
the exact work ID and merged SHA in the existing evidence. The file may remain `proposed` or
`approved`. Existing terminal work files retain their declared outcome. For an app, kit or item
with a shipment boundary, a fresh `done` finish checks the same shipment evidence
as `status`. Missing evidence returns `work-shipment-unverified` and records no
finish. Add the evidence and retry. Follow
[close on shipment](work-files.md#close-on-shipment) for done work. A `superseded` item finishes only when a
work file on the repository's `main` names it in `supersedes` (one ID or a list);
`successor-missing` refuses it otherwise. The `work.finished` payload is
`{repository, id, owner}` for `done`, adds `status` for `cancelled`, and adds `status` and
`successors` (the superseding IDs in ID order) for `superseded`. A payload without `status` reads
as `done`. History pruning never reduces work events, so the extra fields replay and rebuild like
the rest of the payload. A finished record leaves the open items of
[`status`](commands.md#status), whatever its status.

A record's `state` is `finished`, else `blocked`, else `ready`, else `started`, else `recorded` (a
record made only by evidence or import). A finished record carries `finishedStatus` (`done`,
`superseded` or `cancelled`; null until finished) and `successors` (empty unless superseded).
`work show ID` prints the owner, the work file's status and title, the record (with its evidence,
retained items, parent and children) or null, and the holds covering the item. `work history ID`
prints the item's work events in order.

A recorded workspace checkout rebind joins work under the previous and current
repository names. Find and show report one item, including child links under
either name. For a parent with no record, the view lists those links as
top-level `children`. History preserves the original event references. If both names
already have records, the view reports `repositoryContinuity.conflict` and
retains both original records. Ordinary mutations return `work-repository-conflict`.
With one existing record, writes and message transfer checks use its stored
key. A previous name used by another repository in the workspace inventory is
ineligible for continuity projection.

Historical paired finishes, two `work.finished` events in one batch with reciprocal
`pairedRepository` fields, display as one completed pair. Find and show retain both records,
their evidence and children. Independently finished records remain a conflict.

### Hold seam

`work start` and `work show` ask a `HoldLookup` port for the active holds covering the item. The
default, `storeHolds`, reads the [hold records](#holds): a `work:` hold that names the item, a
`role` hold whose owner is the item's owner, and an `app:` hold whose app is the item's
repository. Historical `game:` holds still cover the same repository, and replayed user policy
holds cover items through their ordinary scope. Historical approval-ledger imports recorded each
ledger hold as one `hold.imported` event, which the hold projection applies:

```json
{
  "id": "approval-ledger:<ledger hold ID>",
  "owner": "ROLE or null",
  "reason": "TEXT",
  "state": "the ledger's hold state, such as preserved or released, or null",
  "work": [{ "repository": "R", "id": "W" }],
  "entries": ["<ledger entry ID>"],
  "source": "approval-ledger"
}
```

The event key is `hold.imported:approval-ledger:<first 32 hex of sha256(ledger hold ID)>`. An owner
of null means the ledger names no registered owner: no caller can release the hold through the
fence, so game-coordinator surfaces it to the user.

An imported hold keeps its recorded owner and the work items it names, and its scope reads
`work:<repository>:<id>[,...]`. A ledger state that is null or open projects as `active`; a closed
one (`answered`, `cancelled`, `cleared`, `closed`, `released` or `superseded`) projects as
`released` with no release time, as history. Import never releases a hold; only its owner's
`hold release` does.

## Decision graph

Nodes are work items (`work:<repository>:<id>`), decisions (`decision:<repository>:<id>/D<n>`),
questions (`question:<id>`), roles (`role:<name>`) and commits (`commit:<sha>`). Edges:

| Edge         | From and to                        | Source                                                                       |
| ------------ | ---------------------------------- | ---------------------------------------------------------------------------- |
| `decides`    | decision to work                   | A [decision line](work-files.md#decision-lines), or a store decision record. |
| `answers`    | decision to question               | The line's `answers`, or the record's `question`.                            |
| `owned-by`   | work, or question, to role         | The item's [owner](#work-records); a store work or question record.          |
| `supersedes` | decision to decision, work to work | The line's or record's `supersedes`; front matter `supersedes`.              |
| `related`    | work to work                       | Front matter `related`.                                                      |
| `implements` | commit to work, with the stage     | `work evidence`.                                                             |
| `parent`     | child work to parent work          | `work start --parent`.                                                       |

Git is the durable copy: the work files on each registered repository's `main` (one `git log` per
repository). The store adds work records, the decision records through `listDecisions` and the
questions through `listQuestions` ([questions, holds and decisions](#questions-holds-and-decisions));
a work-file line wins over a store record of the same decision. A bare work ID resolves within its own repository first, else to the
one repository that holds it.

- `graph [--work [REPOSITORY:]ID] [--depth N]` prints every node and edge, or
  the nodes within `--depth` edges (default 2, either direction) of one item, as JSON. `work-unknown` and `work-ambiguous` refuse an ID.
- `graph why --decision [REPOSITORY:]WORK_ID/Dn` prints the decision, the older decisions it
  supersedes and the newer ones that supersede it (nearest first), each with its work item's
  `approved` line, if any, and `current`, the newest of the chain.

Both commands return schema 2 JSON and read Git and the selected store on every invocation.
`unavailable` lists repositories whose work files could not be read.

## Library API

`@andornaut/coordination-kit/build/store` exports:

- `Store.open(clock, path)` opens a bare journal directory or a disposable `:memory:` view.
  `Store.fromEvents(clock, events)` verifies and replays a detached snapshot.
  `Store.forLayout({clock, env}, layout)`, `Store.readLayout({env},
layout)`, `storePath(layout)` and `storeRoot(layout)`. `clock` times the events a store appends;
  `env` is the environment for the Git checks of the file authority. A `readLayout` store refuses
  to time an event (`store-read-only`). The service contexts, such as `StoreServiceContext`, carry the same `clock` and `env`;
  `store.append({key, kind, actor, payload, at?})` returns `{event, duplicate}` and applies the
  projections; `store.transaction(body)` joins nested calls; `store.events({afterSeq, kinds})`,
  `store.head()`, `store.eventByKey(key)`, `store.verify()` and `store.rebuild()`.
- Messages: `sendMessage`, `readInbox`, `peekInbox`, `closeMessage`, `messageStatus`,
  `messageWithBody`,
  `recipientMessages(store, role, states)` and `messageHistory`. They trust their
  `Actor`; a caller that is not the CLI resolves it with `resolveCaller(registry, env, options)`
  or passes a role it owns.
- Wakes: `wakeRecipient(context, role)` after a committed send and `wakeState`. `reportWakeFailures`,
  `wakeFailureReportId`, `workspaceCoordinator`, `WAKE_FAILURE_THRESHOLD` and
  `WAKE_FAILURE_REPORT` implement [wake failure reports](#wake-failure-reports).
- Projections: `PROJECTIONS` and `MESSAGES_PROJECTION`. A new projection is a `Projection` with
  its index names and one applier per event kind. Appliers populate JavaScript maps.
  `rebuild` replays existing events into fresh maps.
- Imported requests: `readRequests` and `REQUESTS_PROJECTION`.
- Notices: `storeNotice(store, sender, notice)` stores a notice once from the required
  `sender`, with `derivedId` for stable IDs. `DELIVERY_KIT_ROLE` and `DELIVERY_KIT_ACTOR` name
  the runner's reserved role.
- Projections: `DELIVERY_PROJECTION`, `QUESTIONS_PROJECTION` and `WORK_PROJECTION` beside
  `MESSAGES_PROJECTION`.
- Questions, holds and decisions: `openQuestion`, `answerQuestion`, `cancelQuestion`,
  `listQuestions`, `setHold`, `releaseHold`, `listHolds`, `listDecisions`
  (the `DecisionRow` records `graph` and `work check --decisions` read), `storeHolds` (the
  default `HoldLookup`), `questionHoldGuard`, `publicText(hostname, value)`, `holdScope` and
  `normalizeOptions`; the work-file half `mainWorkFile`, `fileDecisionNumbers`, `decisionLine` and
  `appendDecisionLine`. Writers trust their `Actor` and refuse another owner's record.
- Sessions and handoffs: `HANDOFFS_PROJECTION`, `recordSession`, `openHandoff`, `readyHandoff`,
  `activeHandoff`, `setHandoffState`, `readHandoff`, `latestHandoff`, `openHandoffsFor`,
  `handoffHolds`, `handoffHoldId`, `HANDOFF_STATES`, `OPEN_HANDOFF_STATES` and
  `HANDOFF_TRANSITIONS`; the CLI services `storeSessionStart`, `storeHandoffOpen`,
  `storeHandoffReady`, `storeHandoffState`, `storeHandoffActive`, `storeHandoffShow` and
  `checkpointPath`.
- Work records: `startWork`, `recordEvidence`, `blockWork`, `unblockWork`, `readyWork`,
  `finishWork`, `readWorkRecord`, `readWorkRecords`, `workHistory`, `WORK_STAGES`,
  `WORK_KINDS` and the `HoldLookup` seam with `HoldCover`. They trust their `Actor`;
  the owner check is the CLI's.
- The CLI services `storeSend`, `storeInbox`, `storeDone`, `storeRetain`, `storeStatus`,
  `storeHistory`, `storeRebuild`, `storeQuestionOpen`,
  `storeQuestionAnswer`, `storeQuestionCancel`, `storeQuestionList`, `storeHoldSet`,
  `storeHoldRelease`, `storeHoldList` and `storeDecisionList`, and `StoreError` with its `code`.

## Requests

Historical `request.imported` events record requests imported from the retired request ledger,
one per open request with the key `request.imported:<id>`:

```json
{
  "id": "R",
  "owner": "ROLE",
  "kind": "request",
  "summary": "TEXT",
  "state": "open",
  "question": "pending",
  "source": { "origin": "owner-attested", "reference": "TEXT" },
  "work": ["ck-0017"],
  "reason": "TEXT or null",
  "requiredOwner": "ROLE or null",
  "updatedAt": "ISO"
}
```

`owner` is the ledger assignment's role, else the request's creator. `work` lists the request's
own ID and its target IDs that have the work-ID shape (`<prefix>-<4 digits>`). `status` lists an
open imported request as a `requested` item of its owner's repository until a work file names it
or a historical `request.closed` event closes it, and as one of the `requests` of each work item
it names. A closed request whose close names a work item lists it with state `closed`.
