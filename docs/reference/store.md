# Coordination store

The append-only journal behind `crew join` and the `msg`, `question`, `hold` and `work`
commands: where it lives, who writes to it, its events and projections, and wakes.

The [operations guide](../guides/operations.md) covers day-to-day tasks such as wake recovery,
backups and pruning.

## Location

The journal is authoritative. Each root keeps one journal at `.coordination-kit/coordination/` in
its primary checkout, whether it configures one app or many. Read-only commands leave a fresh
checkout untouched. The first write creates the journal and refuses with `state-not-ignored`
unless Git ignores `.coordination-kit/coordination/`. Wake files, wake server files
and Codex receipts are in the [state directory](configuration.md#state). Projections are rebuilt
in memory from committed events whenever the store opens. Events keep the names they recorded.
Projections and event reads map former app IDs, crew keys and session names through each later
`name.renamed` event that [app rename and crew rename](commands.md#app-rename-and-crew-rename)
record, `{kind, from, to, sessions?: [{from, to}]}`, including app IDs inside event keys such as
`work.started:APP:WORK_ID`. An event recorded after a rename keeps the name it recorded.
An `app.retired` event, which [app retire](commands.md#app-retire) records with the app and its
crew keys, changes no projection: the retired app's history stays readable, and
[work list](commands.md#work-list) omits its records while the app is not configured.

## Filesystem layout

Sequence numbers below are illustrative.

```text
.coordination-kit/coordination/
├── writer.lock
└── journal/
    └── batches/
        ├── 0000000000000001.json
        └── 0000000000000003.json
```

| Path                               | Content                                                                                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `journal/batches/<first-seq>.json` | One committed transaction: `{"events": [...], "schema": 2}` as canonical JSON. The name is the batch's first sequence padded to 16 digits.               |
| `writer.lock`                      | The journal lock: a writer holds it exclusively, a reader shared. A writer waits up to 5 seconds for it, then refuses with the transient `journal-busy`. |

A batch is written to a temporary file and renamed into place, so a reader sees whole batches
only. [store prune](commands.md#store-prune) writes the replacement journal to `journal.next/`,
renames `journal/` to `journal.old/` and `journal.next/` to `journal/`, then deletes
`journal.old/`. The next writer finishes or discards an interrupted swap. Use the CLI to read and
change coordination state. Keep the journal out of Git and keep backups outside the checkout. See
[configuration and Git boundaries](configuration.md#state).

## Writer fence

Every write is attributed to the actual caller, which comes only from the registered session:

- **Session caller.** The conversation ID is `CLAUDE_CODE_SESSION_ID` on Claude or `CODEX_THREAD_ID` on
  Codex. The caller is the session with that harness and conversation, acting for its crew. An ID
  that no session has is `caller-unbound`, unless it is a proven [/clear](#rebind-after-clear).
  Both variables set is `caller-ambiguous`.
- **Subagents and child threads.** A Claude subagent shares its parent's session ID and so its
  session. A Codex child thread that is no session acts as its nearest spawn ancestor that is a
  Codex session, recorded with that ancestor's conversation ID. The lineage comes from each thread's
  rollout `<sessions>/YYYY/MM/DD/rollout-*-<id>.jsonl`, where `<sessions>` is
  `$CODEX_HOME/sessions`, else `$HOME/.codex/sessions`: its first record is a `session_meta` for
  the thread whose `source.subagent.thread_spawn.parent_thread_id` names the parent, and whose
  `parent_thread_id`, when set, agrees. At most eight generations are walked, and only UUIDv7
  thread IDs, whose creation time bounds the dated directory, are looked up.
- **Operator.** A plain shell, with neither variable set, is the reserved identity
  `coordination-kit/operator`, recorded with a null conversation ID.

Coordination Kit sends its own reports as the reserved `coordination-kit/watchdog`. Both reserved
identities are crews of the `coordination-kit` app: no configuration or registry may declare or
bind them, and neither can receive messages.

Commands that ask who the caller is refuse a plain shell with `session-required`: `crew join`,
`msg inbox` and `question open`.
Other writes accept
the operator. Wrong-target guards apply to session callers: `not-recipient` for another crew's
message, `not-owner` for another crew's question, hold or work item. The operator passes them, and its writes are recorded as the operator's. There are
no identity flags.

The fence reads `registry.json` on every command, so a join or a new conversation takes effect at
once. Anyone with access to the workspace and its state can act as the operator:
restrict filesystem access to the store and its backups accordingly. Locks, registry revisions,
holds and wake guards still apply to the operator.

## Schema

The committed journal is append-only.

| Field      | Content                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `seq`      | 1, 2, 3, ... in commit order.                                                                                                    |
| `key`      | Unique idempotency key per write, such as `msg.sent:<id>` or `hold.set:<id>`.                                                    |
| `kind`     | Dotted lower-case kind, such as `msg.sent`.                                                                                      |
| `actor`    | `crew` and `conversation`: the calling session, the operator or the watchdog. Wake events have a null crew.                      |
| `at`       | ISO 8601 UTC time of the write.                                                                                                  |
| `payload`  | The canonical JSON payload: keys sorted at every depth, no whitespace.                                                           |
| `prevHash` | The previous event's `hash`; 64 zeros for seq 1.                                                                                 |
| `hash`     | sha256 of `prevHash`, a newline and the canonical JSON of `{actor, at, key, kind, payload, schema, seq}`, where `schema` is `1`. |

Coordination Kit writes these kinds:

| Family    | Kinds                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Messages  | `msg.sent`, `msg.taken`, `msg.closed`                                                                                                   |
| Wakes     | `wake.claimed`, `wake.completed`, `wake.refused`, `wake.coalesced`                                                                      |
| Questions | `question.opened`, `question.answer-recorded`, `question.answer-work`, `question.answered`, `question.projection`, `question.cancelled` |
| Holds     | `hold.set`, `hold.released`                                                                                                             |
| Sessions  | `session.started`, `session.left`                                                                                                       |
| Work      | `work.started`, `work.taken`, `work.dropped`, `work.blocked`, `work.unblocked`, `work.ready`, `work.finished`                           |
| Names     | `name.renamed`, `app.retired`                                                                                                           |

A kind without a projection is still stored and chained, so a later projection can read it on its
next rebuild.

Projections, rebuilt from the events:

- `messages`: one row per message: sender, crew, the session or item it was sent to, body and
  `body_sha256`, links, state (`sent`, `taken` or `closed`), the
  session that took it, take and close times, work ID, successor, evidence and transfer.
- `wake_state`, `wake_failures`, `wakes` and `message_wakes`: per session, the wake it has not
  read since; per crew, the refused and failed wakes since the last inbox read; the wake log; the
  wake evidence of each message.
- `questions`, `question_answers`, `decisions` and `holds`, with the Codex question records.
- `work`: [work records](#work-records).
- `sessions`: the latest session start per session.

`store rebuild` verifies the whole hash chain and replays the events into fresh projections. It prints `{schema, verified, events, head}`.

## Message lifecycle

1. `msg send` commits the message as `msg.sent`. Nothing native
   happens before that commit. The sender is the caller, or the address `--from` names, configured
   or not. See [send a message](messages.md#send-a-message).
2. It then attempts its [wakes](#wakes). The wake outcome never changes the message.
3. A session's `msg inbox` takes the messages offered to it in one `msg.taken` event, which also
   clears a wake that went to that session. A read with nothing new writes nothing.
4. The message stays open until a session of the crew closes it with `msg close` or
   `msg close --continue`.
5. `crew leave` records `session.left`: the open messages sent to that session alone close, the
   messages it had taken return to `sent`, and its pending questions pass
   to the lead.

`msg inbox --peek`, `msg show` and `msg history` read without recording anything; see
[read and close messages](messages.md#read-and-close-messages). A send with a
[key](messages.md#message-keys) gets a derived ID, so a retry returns the stored message. Repeating
an identical close is a no-op; any other change to a closed message is `already-closed`. A close
whose key is already used leaves the message open and is `message-close-conflict`.

`msg send` refuses a body over 1 MiB (`body-too-large`) and a body that matches a secret shape
(`secret-shaped-body`). The shapes favour recall over precision; rephrase a refused body that holds
no secret.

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

### Continuing an unresolved message

Use `msg close ID --continue TARGET --evidence REF` once a session has taken the message
(`message-not-taken` otherwise) and the remaining action has a live home:

- `work:APP:WORK_ID`: started, unfinished work, whoever started it;
- `question:ID`: a pending question;
- `message:ID`: an open successor that links the message as `message:ID` or `reply:ID`.

Anything else is `message-transfer-target-not-live`. The close event records the destination, its
owner and the evidence. When the destination belongs to another crew, pass `--acceptance` with a
message from that owner to the recipient crew, sent after the message and taken there, whose links
include `event-kind:message-transfer-accepted`, `message:<message ID>` and the target
(`message-transfer-acceptance-required` otherwise). An identical retry after closure is a no-op.

## Wakes

A wake carries no message payload: it is a fixed [notice](messages.md#wake-notices) telling a
session to read its inbox, and it grants no authority. A send to one session wakes that session
alone. Any other wake of a crew, after a send to the crew or an item, an answered or cancelled
question, a released hold or a leave, wakes each session of the crew that has messages offered to
it, once each, in joining order, with the crew probed once for all of them. A message is offered
to its addressee, the item's assignee or else the lead, when it is known to run or is a Codex
session whose state is unknown; else to the longest-joined session that is; else to the
addressee; a message taken by a session that has stopped is offered again. A Claude session
without a wake server is only assumed to run: it keeps what it took, but a wake to it is `refused`
with `manual-inbox-required`. A stopped session's wake is `refused` with `session-not-running`.
Neither counts toward the [failure streak](#wake-failure-reports), and the messages wait. While the
workspace pause or a hold withholds the crew's wakes, each session stands in as running without
the running check. Each wake counts the messages offered to its session that its next inbox read
takes, less work notices no longer current. A command reports one wake: the first accepted, else
the last attempted, else `none`. One adapter per harness delivers the wake:

- Claude: the session's [wake file](messages.md#wake-files) advances by one, and the
  [wake server](messages.md#wake-channel) serving the session announces it. When the session's
  [wake server file](messages.md#channel-status-file) names a server that runs code other than the
  package installed at its `dist/cli.js` (the version in the `package.json` beside it, or the
  file's digest, differs), the wake is `refused` with `wake-server-stale` and the wake file is not
  advanced, except in the first minute after an install for a server that
  [replaces itself](messages.md#replacement-after-an-install).
- Codex: one control-socket `thread/queue/add`, with a receipt at `wake/codex/<wake-id>.json`
  in the state directory. Definitive outcomes also keep a compact proof in the journal. Once the
  completion is stored, the wake removes its receipt and the receipt's `.lock`: nothing sends that
  wake again, and a later read of it uses the journal proof. An `ambiguous` wake keeps both.

A wake is attempted only when the crew has `sent` messages the chosen session may take and that
session has no outstanding wake that covers them. A session's wake is outstanding from its claim
until the session reads its inbox, leaves or is renamed, or the wake is refused or fails, and only while the
session keeps the conversation the wake went to: after a Claude `/clear` or a Codex rebind moves
the session, the next message wakes the new conversation. A wake to one session neither replaces
nor covers another session's. An outstanding wake covers a later message
for the session whose sender already sent one of the messages that wake was claimed or coalesced
for.
A message from any other sender, or any message while a Claude session's wake server is
stale, gets a new wake, which becomes the outstanding one. A generated work notice whose block or ready transition
is no longer current does not count as a `sent` message here. The store then checks, in order:

1. The registry: a crew with no running session (`session-not-running`) gets no wake. A registry
   that cannot be read guards the wake with the code a command would refuse with:
   `registry-invalid`, `registry-crew-unconfigured` or `registry-unavailable`.
2. The [workspace wake pause](#workspace-wake-pause).
3. The store guard, `questionHoldGuard`: a pending question of the woken session
   (`recipient-question-pending`) or an active hold on the recipient's crew or app
   (`recipient-hold-active`) withholds the wake. A question withholds no other session's wakes.

The guard is checked when claiming a wake and again before native delivery. For Codex the queue
path also checks that the session's conversation has not changed (`recipient-conversation-changed`), that the thread
is a root thread and takes direct input (`input-unavailable`) and waits on no question or approval
(`state-unavailable`), and that no earlier notice for the crew is still queued
(`native-notice-already-queued`, or `native-notice-queue-*` when the queue cannot be read). A
refusal is logged as `refused` and leaves nothing outstanding.

A wake never changes a Codex session's conversation; only
[`session rebind`](commands.md#session-rebind) does. Archiving a thread unloads it, so its session
does not run and the wake is `session-not-running`.

An inbox read by the woken session clears the outstanding wake on either harness. A `refused` or
`failed` wake leaves nothing outstanding, so the next stored message attempts one new wake. An
`accepted` or Codex `ambiguous` wake stays outstanding until that session reads its inbox, leaves
or moves to another conversation; a wake for another session of the crew does not coalesce with
it. An adapter error raised
before anything reaches the harness is `failed`, with its cause as the reason: the refusal code,
`wake-error-CODE` for a system error such as `wake-error-enoent`, else `wake-error`. Only a Codex
error after the queue request may have gone out is `ambiguous`. A claim with no completion after
10 minutes belongs to a process that stopped: the next wake attempt for the crew records it as
`failed` with `wake-claim-abandoned` and wakes again. A message covered by an outstanding wake
records `wake.coalesced`.

Answering or cancelling a question and releasing a hold each wake the affected crew, since the
write may clear its last guard. When that
wake is deferred and messages are still unread, the result reports their count as
`wake.inboxPending` with the command to run. A wake never answers or clears a question or hold.

`msg show ID` reports a message's wake evidence: reason codes and safe references, never native
payloads.
[`store prune`](commands.md#store-prune) removes leftover Codex receipts and
locks once their completions are stored.

### Wake failure reports

Each failed wake counts toward its recipient's streak since its last inbox read, and so does each
refused wake except one withheld by the recipient's own pending question
(`recipient-question-pending`), a hold on the crew or its app (`recipient-hold-active`) or a
[workspace wake pause](#workspace-wake-pause) (`workspace-wake-paused`), which are expected to
wait. When the streak reaches 3, the watchdog stores one message to the
[report recipient](configuration.md#wake-failure-reports), the default crew of the app at `.`. It
names the crew, its latest 20 wake IDs and up
to 20 of its unread message IDs, and links them as `crew`, `wake` and `message` with
`event-kind:wake-failure-report`. The message ID derives from the crew and its last inbox read, so
later failures in the same streak store nothing; the crew's next inbox read starts a new streak.
The store then attempts one wake of the recipient.

The recipient's own failed wakes are never reported to itself.

## Workspace wake pause

`wake pause` waits for in-flight automatic wakes, then writes the marker
`workspace-wakes-paused.json` in the state directory and `wake resume` removes it. Each prints
`{"schema": 1, "paused": BOOL}`, and [status](commands.md#status) reports it as `wakes.paused`. While paused, messages still commit and recipients can
read their inbox, but new wakes are withheld as `workspace-wake-paused` and the
[wake channel](messages.md#wake-channel) announces nothing until `wake resume`. The pause preserves
registry sessions and holds. An unreadable marker reads as paused. Codex input accepted before the
pause stays in the native queue.

## Questions, holds and decisions

### Questions

- `question open --title TEXT` records a pending question owned by the calling session's crew,
  with its harness and conversation. Without an ID it gets the next `q-<crew>-<n>`, with `/` and
  `_` in the crew key written as `-` (`q-archies-dog-walks-tech-3`). Reopening an ID with the same
  owner, title, work, message and options is a no-op (`duplicate: true`); any other reuse is
  `id-conflict`.
- `question answer Q [--work W] --text T [--by user|CREW] [--supersedes Dk]` records the exact
  answer in `question.answer-recorded`, closes the question, then projects the
  [decision line](#decision-lines). The recorded work ID is the default; a different one is
  `work-mismatch`. `--by` defaults to `user`.
- Without a work ID from `--work`, the question or an earlier answer, the answer is recorded with
  `work: null`. It still closes the question, but no decision is numbered: the output has
  `decision: null` and `workFile.reason` `question-work-required`. `--supersedes` needs a work ID.
- Repeating `question answer Q`, with the same `--text` or none, retries the projection of the
  recorded answer, and `--work W` supplies the work item of an answer recorded without one
  (`question.answer-work`). `--store-only` permanently keeps an answered, linked, unnumbered
  question in the store: the output has `decision: null` and `workFile.status: "store-only"`, and
  no Markdown is read.
- `question cancel Q --reason R` cancels a pending question. Repeating the recorded close is a
  no-op; anything else on a closed question is `already-closed`.
- `--depends-on [APP:]WORK_ID` on `question open` fences that work item at start, ready and verify
  (`work-question-pending`) until the question closes. `question.opened` records them as
  `dependsOn`.

The owning crew, from any of its sessions, or the operator answers, links or cancels a
question (`not-owner` otherwise).

A question title keeps its line breaks, up to 4096 UTF-8 bytes (`invalid-title`). Up to 8 options
take a one-line label of at most 200 characters and an optional one-line description of at most
1000 (`invalid-options`). Hold and cancellation reasons are one line of at most 1000 characters
(`invalid-reason`). None may match a secret shape (`secret-shaped-body`). Decision text goes into a
public work file, so it is one line of at most 1000 characters (`invalid-text`) with no secret
shape and no home-directory path, UUID or this machine's host name as a whole word
(`text-not-public`). The host name is read at run time and never stored.

### Native prompt presentation and recovery

Before presenting a Codex or Claude form, record it with `question open`: its exact wording,
ordered options (`--option LABEL`, or `--option-json` objects with a `label` and optional
`description`), `--work` for the decision target and every `--depends-on`. Keep the returned ID
with the form.

- Record only an explicit user answer, with `question answer ID --text TEXT`. An accepted request,
  a default option, a timeout or an undisplayed form is no answer: the question stays pending.
  Record an explicit cancellation with `question cancel`.
- When visibility is unknown, check the question in its owning conversation and present the same
  record again. The CLI records no native request identity.

`question list` and `crew join` report recorded questions independently of native prompt visibility.

### Decision lines

The projection reads `<app path>/docs/work/<W>.md` in the main checkout of the question owner's
app, which must be on the app's default branch (`main-checkout-not-main`). The work item must
belong to that app (`work-app-mismatch`). Once the file is readable, `question.answered` assigns a
number one above the highest in the store and the work file. An earlier unnumbered answer for the
same item must be projected or kept store-only first (`decision-predecessor-pending`).
`--supersedes` must name an existing number (`invalid-supersedes`).

```text
- D<n> (<by>, YYYY-MM-DD; answers <Q>[; supersedes D<k>]): <text>
```

The line uses the UTC date of the answer. It is written atomically under `## Decisions`, replacing
a lone `None yet.` or inserting before the next higher number, and left unstaged. Retrying verifies
the exact line and restores a missing one. A different line with the same number is kept and
reported as `decision-line-conflict`.

When the app's checkout (`app-unavailable`), file or section is unavailable, the answer stays
recorded and the
command succeeds with `workFile.status: "failed"` and a reason. The numbered `decision` is null
until numbering succeeds.

### Holds

`hold set [HOLD_ID] TARGET --reason TEXT` sets a hold owned by the caller:

- `APP/CREW` holds that crew. A hold on the caller's own crew has scope `crew`; on another crew,
  `crew:<CREW>`.
- `APP` holds every crew of the app, scope `app:APP`, including crews added to the app's
  configuration after the hold was set.
- `APP:WORK_ID` holds one work item of a configured app, scope `work:APP:WORK_ID`. A work target
  always names its app, because a bare slug is an address.

An unknown app or crew in an address, or an unknown app in a work target, is `address-unknown`.
Without an ID the hold gets the next
`h-<owner>-<n>`, with `/` and `_` written as `-` (`h-archies-dog-walks-tech-1`). Setting the same
ID again with the same owner, scope and reason while it is active is a no-op; any other reuse,
including after release, is `id-conflict`. `hold release HOLD_ID` releases a hold for its owner or
the operator (`not-owner` otherwise); a repeat is a no-op.

A crew or app hold withholds wakes to each crew it holds. `work take` refuses an item that a hold
covers (`work-held`): a crew hold covers the items its crew owns, an app hold every item of its
app, and a work hold its item. Releasing a hold attempts one wake of each crew it held.

A hold whose app, crew or item no longer exists holds nothing. `hold list` without an address still
lists it, and its owner or the operator can release it.

### Lists

`question list [ADDRESS...]` and `hold list [ADDRESS...]`, with their `--state` filters, take no
caller and print `{schema, questions}` or `{schema, holds}` in recording order. An address selects
the questions owned by, or the holds owned by or holding, those crews; `APP` selects every crew of
the app, and so its app holds. An answered question carries its answer, its latest projection
outcome and its decision. An absent store reads as empty.

## Sessions

`crew join [CREW]` runs at a session's startup or resume, unless a launcher joined the session
with `crew join CREW --harness HARNESS --conversation ID`:

- A session that is no member joins the addressed crew under the next free name. The record stores
  no directory: the session works in its app's directory
  ([crew directories](configuration.md#crew-directories)).
- A member resumes. An address of another crew is `session-in-crew`; without an address, a session
  that is no member is `caller-unbound`.
- A Claude session cleared with `/clear` keeps its membership (below).

Each join appends `session.started` (crew, session name, harness, conversation and CLI version,
plus `replaced`, the previous conversation, after a `/clear` or a Codex reset) and prints the
session, its items, the crew's counts of open messages, pending questions and active holds, and the
next command. The kit keeps no checkpoint; a session rebuilds its state from `git worktree list`,
`work list`, `status ADDRESS` and the reasons of blocked items.

### Rebind after /clear

A Claude `/clear` starts a new conversation ID. The first command of a conversation that no
session has records it on a session when every condition holds:

- `CLAUDE_CODE_SESSION_ID` is a canonical UUID, and exactly one transcript
  `<projects>/*/<id>.jsonl` exists, where `<projects>` is `$CLAUDE_CONFIG_DIR/projects`, else
  `$HOME/.claude/projects`.
- The transcript header (records before the first `user` or `assistant` record, within 64 KiB)
  holds exactly one `derived-from` record for the caller. Its `sessions` list names conversations
  the caller was cleared from, nearest first: the leading entries with `type`
  `claude_code_session`, `via` `clear` and a valid `id` other than the transcript's own. Claude
  Code writes one entry per record, the whole chain in one record, or a mix.
- One of those is a Claude session's conversation; the chain ends at the first such one. When
  none is, the chain goes on with the record of the last one listed. An entry that is anything
  else, such as a later `compact` or `resume` entry, ends the chain there. The chain holds at most
  16 conversations and no cycle.

The command writes the new conversation under the registry revision it read, appends the replaced
IDs, oldest first, to the session's [clear chain](registry.md#clear-chain) and continues as that session. A
changed revision is retried once, then `registry-conflict`. When the command is `crew join`, the
output adds `cleared` with the old ID.

### Codex reset rebind

`session rebind SESSION --from OLD_UUID --to NEW_UUID` records a `session.started` event with
`replaced` and key `session.started:rebind:NEW_UUID`. The registry's bounded `codexResetFrom`
chain records the old ID alongside the conversation update, under the same registry revision
check. The exact source thread supplies its native project membership. The target must have the
same membership or be ungrouped, and both roots must match the crew's checkout. An exact retry can
complete a missing event after an interrupted journal commit. If pruning removed the receipt, it
reuses the latest start of the session. Questions keep their message native prompt thread.

### Mistral harness

Mistral sessions use the same registry, work and inbox records. The native startup hook records one
marker per live Vibe TUI PID in `.coordination-kit/mistral-sessions/<pid>.json` with schema 1,
`pid`, `startTime` (decimal string), `conversation`, `cwd`, `crew` (the crew) and `active` (Boolean).
Ordinary calls verify the live ancestor and checkout. Markers are published after a successful
join; inactive markers retain successful predecessors but convey no authority. A conversation must
identify exactly one live active marker throughout caller verification. A wake whose target is a
Mistral session records `wake.refused` with `manual-inbox-required`. This expected guard does not
count toward the wake failure streak. There is no native delivery attempt.

### Pi and Pi Roam harnesses

Pi and Pi Roam sessions use the same registry, work and inbox records, and keep no markers. Their
wakes are [wake files](messages.md#wake-files) that the [Pi wake relay](messages.md#pi-wake-relay)
prints. A Pi relay's status file records the Pi process as `frontend`, `{pid, startTime, cwd}`,
which proves a `/new` rebind. Its `session.started` event has the key `session.started:rebind:TO`
and `replaced` set to the conversation it left. The kit reads no Pi or Pi Roam session store.

## Work records

Owner, scope and decisions stay in the work file, `<app path>/docs/work/<id>.md` on its
checkout's [default branch](configuration.md#remote-and-default-branch). The store holds each
item's live progress, keyed by app ID and work ID. Commands take `APP:WORK_ID`, or a bare ID in
the app holding the working directory or the only app (`work-app-required` otherwise). See
[work files](work-files.md).

The owner is the front-matter `owner`, one crew of the app (`APP/CREW`, or `APP` for a single-crew
app); else the app's only crew (`owner-unresolved` in an app with several crews). The owner or the
operator writes (`not-owner` otherwise). The work file is read from the checkout's local default
branch (`work-file-missing` when absent, `work-file-invalid` when it is not a regular file, lacks
valid front matter or names another ID, or Git cannot read it, with the cause as its `reason`).

| Verb                                       | Event                        | Rule                                                                                                                                                        |
| ------------------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`work take`](commands.md#work-take)       | `work.started`, `work.taken` | Status `proposed` or `approved` (`work-not-open`), no covering hold (`work-held`). The first take adds `work.started`. Another parent is `parent-conflict`. |
| [`work drop`](commands.md#work-drop)       | `work.dropped`               | The session that has the item, or the operator (`work-taken`).                                                                                              |
| [`work block`](commands.md#work-block)     | `work.blocked`               | Not finished. A named owner must be a registered crew (`owner-unregistered`).                                                                               |
| [`work unblock`](commands.md#work-unblock) | `work.unblocked`             | Clears the open block.                                                                                                                                      |
| [`work ready`](commands.md#work-ready)     | `work.ready`                 | Started (`work-not-started`), not blocked (`work-blocked`), not finished, and its AI review passed when required.                                           |
| [`work close`](commands.md#work-close)     | `work.finished`              | See [close](#close).                                                                                                                                        |

`work.taken` records `{repository, id, session, harness, conversation}`, and `work.dropped`
`{repository, id, session}`. A take from another session, a drop and `session.left` move the
assignee to the record's `previous`. `work sync` shares `work.started` without the session.

Reasons and references are single lines and refused when secret-shaped (`secret-shaped-text`).

A new block naming a crew sends that crew a notice, and a child becoming ready sends its parent's
owner a notice. The transition and its notice commit together, then one wake follows. A
repeated transition writes nothing.

### Close

`work close WORK` closes a `done` item once it is released, a `superseded` item once a successor
names it, and a `cancelled` item; see [work close](commands.md#work-close).

The `work.finished` payload is `{repository, id, owner, sha}` for `done`, where `repository` holds
the app ID and `sha` the released commit; it adds `status` for `cancelled`, and `status` and
`successors` for `superseded`. A record's `commit` is that `sha`. A record's `state` is `finished`, else `blocked`, else `ready`, else `started`, else `recorded`.
`work show` prints the owner, the work file's status and title, the record or null, the covering
holds, the assignment, the branch and the worktree. `work history` prints the item's events in order.
