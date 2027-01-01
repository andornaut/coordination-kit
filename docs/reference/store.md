# Coordination store

The append-only journal behind `session join` and the `msg`, `question` and `work` commands: where it lives, who writes to it, its events and projections, and wakes.

The [operations guide](../guides/operations.md) covers day-to-day tasks such as wake recovery,
backups and pruning.

## Location

The journal is authoritative. Each root keeps one journal at `.coordination-kit/coordination/` in
its primary checkout, whether it configures one project or many. Read-only commands leave a fresh
checkout untouched. The first write creates the journal and refuses with `state-not-ignored` unless
Git ignores `.coordination-kit/coordination/`; a first [session join](commands.md#session-join) checks this
before it registers the session. Wake files and connection files are in the
[state directory](configuration.md#state). Projections are rebuilt
in memory from committed events whenever the store opens. Events keep the names they recorded.
Projections and event reads map former project IDs, addresses and session names through each later
`name.renamed` event that [project rename and role rename](commands.md#project-rename-and-role-rename)
record, `{kind, from, to, sessions?: [{from, to}]}`, including project IDs inside event keys such as
`work.started:PROJECT:WORK_ID`. An event recorded after a rename keeps the name it recorded.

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

Every write is attributed to the actual caller: the calling session or the operator, as
[identity](commands.md#identity) defines them. An event of the operator has a null conversation ID.

A Codex child thread that is no session is recorded with the conversation ID of its nearest spawn
ancestor that is a Codex session. The lineage comes from each thread's rollout
`<sessions>/YYYY/MM/DD/rollout-*-<id>.jsonl`, where `<sessions>` is `$CODEX_HOME/sessions`, else
`$HOME/.codex/sessions`: its first record is a `session_meta` for the thread whose
`source.subagent.thread_spawn.parent_thread_id` names the parent, and whose `parent_thread_id`,
when set, agrees. At most eight generations are walked, and only UUIDv7 thread IDs, whose creation
time bounds the dated directory, are looked up.

Coordination Kit sends its own reports as the reserved `coordination-kit/watchdog`. No
[reserved address](configuration.md#projects-and-roles) can receive messages.

Wrong-target guards apply to session callers: `recipient-mismatch` for another role's message,
`owner-mismatch` for another role's question or work item. The operator passes them, and its writes are
recorded as the operator's.

The fence reads `registry.json` on every command, so a join or a new conversation takes effect at
once. Anyone with access to the workspace and its state can act as the operator:
restrict filesystem access to the store and its backups accordingly. Locks, registry revisions
and wake guards still apply to the operator.

## Schema

The committed journal is append-only.

| Field      | Content                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `seq`      | 1, 2, 3, ... in commit order.                                                                                                           |
| `key`      | Unique key per event, such as `msg.sent:<id>`; an idempotent retry returns it, but reuse by a new transition is `event-key-conflict`.   |
| `kind`     | Dotted lower-case kind, such as `msg.sent`.                                                                                             |
| `actor`    | `crew`, which holds the address, and `conversation`: the calling session, the operator or the watchdog. Wake events have a null `crew`. |
| `at`       | ISO 8601 UTC time of the write.                                                                                                         |
| `payload`  | The canonical JSON payload: keys sorted at every depth, no whitespace.                                                                  |
| `prevHash` | The previous event's `hash`; 64 zeros for seq 1.                                                                                        |
| `hash`     | sha256 of `prevHash`, a newline and the canonical JSON of `{actor, at, key, kind, payload, schema, seq}`, where `schema` is `1`.        |

`role.removed` names the last role that `role remove` leaves, for a repeat after an interruption.

Events hold an address in a field named `crew`, or several in `crews`, `fromAddress` as `fromCrew`, and a
project in `app` or `apps`. The `kind` of a `name.renamed` event is `app` for a project and `crew` for a role. A Codex
wake claim holds the command of its notice in `inbox`, and `manual-list-required` is recorded as `manual-inbox-required`.

Coordination Kit writes these kinds:

| Family    | Kinds                                                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Messages  | `msg.sent`, `msg.taken`, `msg.closed`                                                                                                                    |
| Wakes     | `wake.claimed`, `wake.completed`, `wake.refused`, `wake.coalesced`                                                                                       |
| Questions | `question.opened`, `question.answer-recorded`, `question.cancelled`                                                                                      |
| Sessions  | `session.started`, `session.left`                                                                                                                        |
| Work      | `work.started`, `work.taken`, `work.dropped`, `work.blocked`, `work.unblocked`, `work.reviewed`, `work.finished`, and `work.ready` of an earlier version |
| Names     | `name.renamed`                                                                                                                                           |
| Roles     | `role.removed`                                                                                                                                           |
| Projects  | `project.moved`                                                                                                                                          |

A [move of a project](commands.md#projects-of-another-workspace) records `project.moved` in both journals: it ends the
open items in the one that the project leaves, and the other gets copies of the events that opened them. A copy
keeps its time, so the times in a journal are not always in order.

A kind without a projection is still stored and chained. A journal may also hold `hold.set`,
`hold.released` and `app.retired`, which project nothing, `msg.closed` events with a `transfer`,
`work`, `supersededBy` or `evidence` and `question.opened` events with `dependsOn` or `message`,
which the projections ignore, and `question.answer-work`, `question.answered` and `question.projection`, from which the
`questions` projection reads the answers they record.

Projections, rebuilt from the events:

- `messages`: one row per message: sender, address, the session or item it was sent to, whether it is for information only (`fyi`), body and
  `body_sha256`, links, state (`sent`, `taken` or `closed`), the
  session that took it, take and close times.
- `wake_state`, `wake_failures`, `wakes` and `message_wakes`: per session, the wake it has not
  read since; per role, the refused and failed wakes since its last message read, with the key of
  that read; the wake log; the
  wake evidence of each message.
- `questions`: one row per question, with its options, its answer and the thread of a Codex session's.
- `work`: [work records](#work-records).
- `sessions`: the latest session start per session.

The keys of `msg.taken` and of the work transitions after the start (`work.taken`, `work.dropped`,
`work.blocked`, `work.unblocked`, `work.reviewed` and `work.ready`) end in a random UUID.
[store prune](commands.md#store-prune) keeps each kept event's key, IDs and links and renumbers
`seq`, so nothing refers to an event by `seq`.

[store verify](commands.md#store-verify) verifies the whole hash chain, writes nothing and prints
the number of events and the head sequence. A batch file that cannot be read, or a stray file among the batches,
is `journal-corrupt`, whose `reason` names `batches/FILE`; a break in the chain is
`journal-chain-broken` with `at seq N`.

## Message lifecycle

1. `msg send` commits the message as `msg.sent`. Nothing native
   happens before that commit. The sender is the caller, or the address `--from` names, configured
   or not. See [send a message](messages.md#send-a-message).
2. It then attempts its [wakes](#wakes). The wake outcome never changes the message.
3. A session's `msg list` takes the messages offered to it in one `msg.taken` event, which also
   clears a wake that went to that session, and closes those sent with `--fyi` with one `msg.closed`
   each in the same transaction. A read with nothing new and no wake to clear
   writes nothing.
4. The message stays open until a session of the role closes it with `msg close`.
5. `session remove` records `session.left`: the open messages sent to that session alone close, the
   messages it had taken return to `sent`, and its pending questions pass
   to the lead.

`msg list --peek`, `msg show` and `msg history` read without recording anything; see
[read and close messages](messages.md#read-and-close-messages). A send with a
[key](messages.md#message-keys) gets a derived ID, so a retry returns the stored message. Closing
a closed message is a no-op. A close
whose key is already used leaves the message open and is `message-close-conflict`.

`msg send` refuses a body over 1 MiB (`body-too-large`) and a body that matches a secret shape
(`body-secret`). The shapes favour recall over precision; rephrase a refused body that holds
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

## Wakes

A wake carries no message payload: it is a fixed [notice](messages.md#wake-notices) telling a
session to read its messages, and it grants no authority. A send to one session wakes that session
alone. Any other wake of a role, after a send to the role or an item, an answered or cancelled
question or a removal, wakes each session of the role that has messages offered to
it, once each, the lead first, with the role probed once for all of them. A message to an item is offered to the
session that has the item while that session is known to run or its state is unknown. Any other is offered to the lead when it is known to run or its
state is unknown; else to the role's first session that is, in the order of `session list`; else to the
lead; a message taken by a session that has stopped is offered again. A Claude or Grok session
without a connection to the wake service is only assumed to run: it keeps what it took, but a wake to it is `refused`
with `manual-list-required`. A stopped session's wake, also that of one [archived in the Claude
app](commands.md#archived-sessions), is `refused` with `session-not-running`.
Neither counts toward the [failure streak](#wake-failure-reports), and the messages wait. While the
workspace pause withholds every wake, each session stands in as running without
the running check. Each wake counts the messages offered to its session that its next `msg list`
takes, less work notices no longer current. A command reports one wake: the first accepted, else
the last attempted, else `none`. One adapter per harness delivers the wake:

- Claude, Grok, Pi, Pi Roam and Vibe: the session's [wake file](messages.md#wake-files) advances by one, and the
  [wake service](service.md) announces it. See [announcing a wake](messages.md#announcing-a-wake) for
  refusals and recovery when the service is unreachable or incompatible.
- Codex: the claimed notice, sent once on the control socket, whose outcome the completion
  records. While a turn runs it is a `turn/steer`, which the agent sees at its next step. When the
  session is idle, also after a failed turn, or Codex refuses the steer, as for a review or a compaction, it is a
  `thread/queue/add`. After an interrupted turn Codex holds its queue until someone types, so the wake
  then starts the queue with `thread/queue/start`; when Codex does not, the outcome is `ambiguous`,
  or `refused` for a notice that was already there, with the reason `queue-not-started`. Otherwise the outcome is `accepted` when the response matches the request, `failed`
  when Codex refuses the queue add, and `ambiguous` when no response comes or it matches another
  request. Nothing sends that wake again; a repeated wake costs the session one `msg list`.

A wake is attempted only when the role has `sent` messages the chosen session may take and that
session has no outstanding wake that covers them. A session's wake is outstanding from its claim
until the session reads its messages, is removed or renamed, or the wake is refused or fails, and only while the
session keeps the conversation the wake went to: after a Claude `/clear` or a Codex rebind moves
the session, the next message wakes the new conversation. A wake to one session neither replaces
nor covers another session's. An outstanding wake covers a later message
for the session whose sender already sent one of the messages that wake was claimed or coalesced
for.
A message from any other sender, and any message from 10 minutes after the claim, gets a new wake for all the waiting
messages, which becomes the outstanding one: the turn of the first may have failed, for example on a usage limit. A generated work notice whose block
is no longer current does not count as a `sent` message here. The store then checks, in order:

1. The registry: a role with no running session (`session-not-running`) gets no wake. A registry
   that cannot be read guards the wake with the code a command would refuse with:
   `registry-invalid`, `registry-role-unconfigured` or `registry-unavailable`.
2. The [workspace wake pause](#workspace-wake-pause).
3. The store guard, `questionGuard`: a pending question of the woken session
   (`recipient-question-pending`) withholds the wake. A question withholds no other session's
   wakes.

The guard is checked when claiming a wake and again before native delivery. For Codex the queue
path also checks that the session's conversation has not changed (`recipient-conversation-changed`), that the thread
is a root thread and takes direct input (`input-unavailable`) and waits on no question or approval
(`state-unavailable`), and that no earlier notice for the role is still queued
(`native-notice-already-queued`, or `native-notice-queue-*` when the queue cannot be read). A
refusal is logged as `refused` and leaves nothing outstanding.

A wake never changes a Codex session's conversation; only
[`session observe`](commands.md#session-observe) does, after a reset. Archiving a thread unloads it, so its session
does not run and the wake is `session-not-running`.

A message read by the woken session clears the outstanding wake on either harness. A `refused` or
`failed` wake leaves nothing outstanding, so the next stored message attempts one new wake. An
`accepted` or Codex `ambiguous` wake stays outstanding until a new wake replaces it or that session reads its messages, is
removed or moves to another conversation; a wake for another session of the role does not coalesce with
it. An adapter error raised
before anything reaches the harness is `failed`, with its cause as the reason: the refusal code,
`wake-error-CODE` for a system error such as `wake-error-enoent`, else `wake-error`. Only a Codex
error after the queue request may have gone out is `ambiguous`. A claim with no completion after
10 minutes belongs to a process that stopped: the next wake attempt for the role records it as
`failed` with `wake-claim-abandoned` and wakes again. A message covered by an outstanding wake
records `wake.coalesced`.

Answering or cancelling a question wakes the affected role, since the write may clear its last
guard. When that
wake is deferred and messages are still unread, the result reports their count as
`wake.messagesPending` with the command to run. A wake never answers or clears a question.

`msg show ID` reports a message's wake evidence: reason codes and safe references, never native
payloads.

### Wake failure reports

Each failed wake counts toward its recipient's streak since it last read its messages, and so does each
refused wake except those expected to wait: `recipient-question-pending`, `workspace-wake-paused`,
`session-not-running` and `manual-list-required`. When the streak reaches 3, the watchdog stores one message to the
[report recipient](configuration.md#wake-failure-reports), the default role of the [coordinator](configuration.md#coordinator). It
names the role, its latest 20 wake IDs and up
to 20 of its unread message IDs, and links them as `address`, `wake` and `message` with
`event-kind:wake-failure-report`. The message ID derives from the role and its last read, so
later failures in the same streak store nothing; the role's next read starts a new streak.
The store then attempts one wake of the recipient.

The recipient's own failed wakes are never reported to itself.

## Workspace wake pause

`wake pause` waits for in-flight automatic wakes, then writes the marker
`workspace-wakes-paused.json` in the state directory and `wake resume` removes it. [status](commands.md#status) reports the pause. While paused, messages still commit and recipients can
read their messages, but new wakes are withheld as `workspace-wake-paused` and the
[wake service](messages.md#announcing-a-wake) announces nothing until `wake resume`. The pause preserves
registry sessions. An unreadable marker reads as paused. Codex input accepted before the
pause stays in the native queue.

## Questions and decisions

### Questions

- `question open --text TEXT`, or `--text-file FILE`, records a pending question owned by the calling session's role,
  with its harness and conversation. Without an ID it gets the next `q-<address>-<n>`, with `/` and
  `_` in the address written as `-` (`q-archies-dog-walks-tech-3`). Reopening an ID with the same
  owner, text, work and options is a no-op (`duplicate: true`); any other reuse is
  `id-conflict`.
- `question answer Q [--work W] --text T`, or `--text-file FILE`, records the user's exact answer in
  `question.answer-recorded` and closes the question. The question's work ID is the default; a
  different one is `work-mismatch`. Repeating the recorded answer is a
  no-op (`duplicate: true`). An answer that another session or the operator records is also sent to the session that asked,
  in the same transaction.
- The command prints the [decision line](work-files.md#decision-lines) for the answer's work file
  and leaves the file as it is: the agent adds the line. It reads `<project path>/docs/work/<W>.md` in
  the main checkout of the question owner's project: one line there that answers the question is
  printed as it is; otherwise the number is one above the file's highest, or `D<n>` when the answer
  has no work item, the file cannot be read or several of its lines answer the question.
- `question cancel Q --reason R` cancels a pending question. Repeating the recorded close is a
  no-op; anything else on a closed question is `question-closed`.
- A pending question holds back no work item. Block an item that must wait for the answer with
  `work block --reason`, and clear it with `work unblock`.

The owning role, from any of its sessions, or the operator answers or cancels a
question (`owner-mismatch` otherwise).

A question keeps its line breaks (`text-invalid` when it is blank, too long or has a carriage return or NUL); its event and row call the text `title`. Up to 8 options
take a one-line label each (`options-invalid`). A cancellation reason is one line (`reason-invalid`).
[Text limits](commands.md#text-limits) has the lengths, which hold for new text only. None may match a secret shape (`body-secret`). Decision text goes into a
public work file, so it is one line (`text-invalid`) with no secret
shape and no home-directory path, UUID or this machine's host name as a whole word
(`text-not-public`). The host name is read at run time and never stored.

### Native prompt presentation and recovery

Before presenting a Codex or Claude form, record it with `question open`: its exact wording,
ordered options (`--option LABEL`), and `--work` for the decision target. Keep the returned ID
with the form.

- Record only an explicit user answer, with `question answer ID --text TEXT`. An accepted request,
  a default option, a timeout or an undisplayed form is no answer: the question stays pending.
  Record an explicit cancellation with `question cancel`.
- When visibility is unknown, check the question in its owning conversation and present the same
  record again. The CLI records no native request identity.

`question list` and `session join` report recorded questions independently of native prompt visibility.

### Lists

[`question list [ADDRESS...]`](commands.md#question-list) takes no caller and lists the pending questions by default. `PROJECT` selects every role
of the project. An absent store reads as empty.

## Sessions

[`session join`](commands.md#session-join) runs at a session's startup or resume, unless `session start`
joined the session. Each join appends `session.started`
(address, session name, harness, conversation and CLI version, plus `replaced`, the previous
conversation, after a `/clear`, a Grok or Pi `/new`, a Grok `/fork` or a Codex reset). The kit keeps no checkpoint; a session rebuilds its state from `git worktree list`,
`work list`, `status ADDRESS` and the reasons of blocked items.

### Rebind after /clear

A Claude `/clear` starts a new conversation ID. For a session that `session start` launched, the hook that shows
the startup instructions records it at once, in the background, by the ID that the session was launched with. For
any other, or when that failed, the first command of a conversation that no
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
changed revision is retried once, then `registry-conflict`. When the command is `session join`, the
output adds `cleared` with the old ID.

A `/resume` of a conversation in the session's clear chain moves the session back to it. Only the hook does that, in the
Claude process that started the connector of the session's [connection](messages.md#connection-file): a command
of a conversation that the session left, as from a background agent, moves nothing. The conversation had its startup
instructions, so it gets none. A `/resume` of any other conversation moves nothing, and `status` does not show it: the
commands of that window are refused with `caller-unbound` until `/resume` of the session's own conversation or
[`session restart`](commands.md#session-restart).

### Codex reset rebind

When a Codex session goes from thread `OLD_UUID` to `NEW_UUID`, `session observe` records a `session.started` event with
`replaced` and key `session.started:rebind:NEW_UUID`. The registry's bounded `codexResetFrom`
chain records the old ID alongside the conversation update, under the same registry revision
check. The exact source thread supplies its Codex project membership. The target must have the
same membership or be ungrouped, and both roots must match the role's checkout. An exact retry can
complete a missing event after an interrupted journal commit. If pruning removed the receipt, it
reuses the latest start of the session. Questions keep their original native prompt thread.

### Vibe harness

Mistral Vibe sessions use the same registry, work and message records. Their
wakes are [wake files](messages.md#wake-files) that the [relay](messages.md#vibe-relay) of the session announces. A wake
whose target has no connection records `wake.refused` with `manual-list-required`. This expected guard does not
count toward the wake failure streak.

### Grok harness

Grok Build sessions use the same registry, work and message records. Their wakes are [wake files](messages.md#wake-files)
that the [companion](messages.md#grok-companion) of the session announces. A wake whose target has no connection records
`wake.refused` with `manual-list-required`, as for Vibe.

### Pi and Pi Roam harnesses

Pi and Pi Roam sessions use the same registry, work and message records. Their
wakes are [wake files](messages.md#wake-files) that [their connections](messages.md#pi-and-pi-roam)
to the wake service announce. A Pi session's [connection file](messages.md#connection-file) records the Pi process, which
proves a `/new` rebind. Its `session.started` event has the key `session.started:rebind:TO`,
with `:REVISION` of the registry after it when a `/resume` moved the session back, and `replaced` set to the conversation it left. The kit reads no Pi or Pi Roam session store.

## Work records

The [work file](work-files.md) records the owner, scope and decisions in
`<project path>/docs/work/<id>.md`. Commands read the local
[default branch](configuration.md#remote-and-default-branch) or, before a required
[pull request](work-files.md#pull-requests) merges, the item's branch. The store tracks progress by
project ID and work ID. Commands accept a [work reference](work-files.md#work-references).

The `role` field names the owner. Omit it to use the project's default role. An unknown role gives
`owner-unresolved`. Only the owner or operator can write (`owner-mismatch`).

A missing file gives `work-file-missing`. If Git can't read it, it isn't a regular file, its front
matter is invalid or its ID differs, `work-file-invalid` includes the cause in `reason`.

| Verb                                       | Event                        | Rule                                                                                                                        |
| ------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [`work take`](commands.md#work-take)       | `work.started`, `work.taken` | Status `proposed` or `approved` (`work-not-open`). The first take adds `work.started`. Another parent is `parent-conflict`. |
| [`work drop`](commands.md#work-drop)       | `work.dropped`               | The session that has the item, or the operator (`work-taken`).                                                              |
| [`work block`](commands.md#work-block)     | `work.blocked`               | Not finished. A named owner must be a configured role (`owner-unknown`).                                                    |
| [`work unblock`](commands.md#work-unblock) | `work.unblocked`             | Clears the open block.                                                                                                      |
| [`work review`](commands.md#work-review)   | `work.reviewed`              | Not finished. Replaces the review before it.                                                                                |
| [`work close`](commands.md#work-close)     | `work.finished`              | See [close](#close).                                                                                                        |

`work.taken` records `{repository, id, session, harness, conversation}`, and `work.dropped`
`{repository, id, session}`. A take from another session, a drop and `session.left` move the
assignee to the record's `previous`. `work sync` shares `work.started` without the session.

`work.reviewed` records `{repository, id, verdict, findings, base, head, paths, harness}`.
`paths` lists the files changed. The kit omits finding text that matches a secret format.
The event stays while the item is open and moves with the project.

`work sync` shares the close but keeps reviews local. Close the item on the machine where it passed
or repeat the required review on the other machine to avoid `review-required`.

`work.started`, `work.blocked`, `work.unblocked` and `work.finished` also record `author`, `{name, email}` from Git's
`user.name` and `user.email` in the project's checkout. Each is one line within the [limit](commands.md#text-limits) of a label; one that is not
configured, longer or secret-shaped is left out, and without both there is no `author`. An imported
entry loses a secret-shaped name or email in the same way.

A start that this clone records has `local: true`, which `work sync` does not share. `work take` uses it to tell a start
of its own from an imported one. Without the mark, a start that names no conversation counts as imported.

A block reason is one line within its [limit](commands.md#text-limits) (`reason-invalid`) and refused when secret-shaped
(`text-secret`).

A new block naming a role other than the caller's sends that role a notice when it
has a session, and a child that closes sends its open parent's
owner a message. Each links the item, `work:PROJECT:WORK_ID`. The notice of a block or an assignment also links its transition,
`work-action:ACTION:UUID`, where `ACTION` is `blocked` or `taken` and `UUID` the end of the
transition's key; a transition without such a key is `work-action-source-missing`. The transition
and its notice commit together, then one wake follows. A repeated transition writes nothing.

### Close

`work close WORK` closes a `done` item once it is released, a `superseded` item once a successor
names it, and a `cancelled` item; see [work close](commands.md#work-close).

The `work.finished` payload is `{repository, id, author, owner, sha}` for `done`, where `repository` holds
the project ID and `sha` the released commit; it adds `status` for `cancelled`, and `status` and
`successors` for `superseded`. `unreviewed` is the user's reason for a close without the review that the item needs. A record's `commit` is that `sha`. A record's `state` is `finished`, else `blocked`, else `started`, else `recorded`.
`work show` prints the owner, the work file's status and title, the record or null, the
assignment, the branch, the worktree and the state of its plan, review and pull request. `work history` prints the item's events in order.
