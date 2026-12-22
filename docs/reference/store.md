# Coordination store

The append-only journal behind `role join` and the `msg`, `question`, `hold`, `handoff` and `work`
commands: where it lives, who writes to it, its events and projections, and wakes.

The [operations guide](../guides/operations.md) covers day-to-day tasks such as wake recovery,
backups and pruning.

## Location

The journal is authoritative. Each root keeps one journal at `.coordination-kit/coordination/` in
its primary checkout, whether it configures one app or many. Read-only commands leave a fresh
checkout untouched. The first write creates the journal and refuses with `state-not-ignored`
unless Git ignores `.coordination-kit/coordination/`. Wake files, channel files
and Codex receipts are in the [state directory](configuration.md#state). Projections are rebuilt
in memory from committed events whenever the store opens. Events keep the names they recorded.
Projections and event reads map former app IDs and role keys through each later `name.renamed`
event that [role rename](commands.md#role-rename) records, including names inside event keys such
as `work.started:APP:WORK_ID`. An event recorded after a rename keeps the name it recorded.
An `app.retired` event, which [role retire](commands.md#role-retire) records with the app and its
role keys, changes no projection: the retired app's history stays readable, and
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

Every write is attributed to the actual caller, which comes only from the session binding:

- **Session caller.** The native ID is `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. The caller
  is the registered role whose effective harness conversation equals that ID. An ID that binds no
  role is `caller-unbound`. Both variables set, or an ID that matches several roles, is
  `caller-ambiguous`.
- **Subagents and child threads.** A Claude subagent shares its parent's session ID and so its
  binding. A Codex child thread whose own ID binds no role acts as its nearest spawn ancestor
  bound on Codex, recorded with that ancestor's native ID. The lineage comes from each thread's
  rollout `<sessions>/YYYY/MM/DD/rollout-*-<id>.jsonl`, where `<sessions>` is
  `$CODEX_HOME/sessions`, else `$HOME/.codex/sessions`: its first record is a `session_meta` for
  the thread whose `source.subagent.thread_spawn.parent_thread_id` names the parent, and whose
  `parent_thread_id`, when set, agrees. At most eight generations are walked, and only UUIDv7
  thread IDs, whose creation time bounds the dated directory, are looked up.
- **Operator.** A plain shell, with neither variable set, is the reserved identity
  `coordination-kit/operator`, recorded with a null native ID.
- **Handoff target.** A session bound to no role whose conversation is a role's recorded target in
  an open handoff to its harness acts as that role in the few commands that accept it; see
  [identity](commands.md#identity). Its events record the role and the target's native ID.

Coordination Kit sends its own reports as the reserved `coordination-kit/watchdog`. Both reserved
identities are roles of the `coordination-kit` app: no configuration or registry may declare or
bind them, and neither can receive messages.

Commands that ask who the caller is refuse a plain shell with `session-required`: `role join`,
`msg inbox`, `question open` and `handoff ready` without an address.
Other writes accept
the operator. Wrong-target guards apply to session callers: `not-recipient` for another role's
message, `not-owner` for another role's question, hold or work item, and the handoff source and
target checks. The operator passes them, and its writes are recorded as the operator's. There are
no identity flags.

The fence reads `registry.json` on every command, so a harness switch or a rebind after `/clear`
takes effect at once. Anyone with access to the workspace and its state can act as the operator:
restrict filesystem access to the store and its backups accordingly. Locks, registry revisions,
holds and wake guards still apply to the operator.

## Schema

The committed journal is append-only.

| Field      | Content                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `seq`      | 1, 2, 3, ... in commit order.                                                                                                    |
| `key`      | Unique idempotency key per write, such as `msg.sent:<id>` or `hold.set:<id>`.                                                    |
| `kind`     | Dotted lower-case kind, such as `msg.sent`.                                                                                      |
| `actor`    | `role` and `nativeId`: the session binding, the operator or the watchdog. Wake events have a null role.                          |
| `at`       | ISO 8601 UTC time of the write.                                                                                                  |
| `payload`  | The canonical JSON payload: keys sorted at every depth, no whitespace.                                                           |
| `prevHash` | The previous event's `hash`; 64 zeros for seq 1.                                                                                 |
| `hash`     | sha256 of `prevHash`, a newline and the canonical JSON of `{actor, at, key, kind, payload, schema, seq}`, where `schema` is `1`. |

Coordination Kit writes these kinds:

| Family    | Kinds                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Messages  | `msg.sent`, `inbox.read`, `msg.collected`, `msg.closed`                                                                                 |
| Wakes     | `wake.claimed`, `wake.completed`, `wake.guarded`, `wake.coalesced`                                                                      |
| Questions | `question.opened`, `question.answer-recorded`, `question.answer-work`, `question.answered`, `question.projection`, `question.cancelled` |
| Holds     | `hold.set`, `hold.released`                                                                                                             |
| Sessions  | `session.started`, `handoff.opened`, `handoff.ready`, `handoff.target`, `handoff.state`                                                 |
| Work      | `work.started`, `work.blocked`, `work.unblocked`, `work.ready`, `work.finished`                                                         |
| Names     | `name.renamed`, `app.retired`                                                                                                           |

A kind without a projection is still stored and chained, so a later projection can read it on its
next rebuild.

Projections, rebuilt from the events:

- `messages`: one row per message: sender, recipient, body and `body_sha256`, links, state
  (`sent`, `delivered`, `handled` or `superseded`), delivery and close times, work ID, successor,
  evidence and transfer.
- `wake_state`, `wake_failures`, `wakes` and `message_wakes`: per recipient, whether a wake is
  pending and which is outstanding, and the guarded and failed wakes since the last inbox read;
  the wake log; the wake evidence of each message.
- `questions`, `question_answers`, `decisions` and `holds`, with the Codex question records.
- `work`: [work records](#work-records).
- `sessions`, `handoffs` and `handoff_roles`: the latest session start per role and the handoff
  records, with each role's ready time and recorded target.

`store rebuild` verifies the whole hash chain and replays the events into fresh projections. It prints `{schema, verified, events, head}`.

## Message lifecycle

1. `msg send` commits the original as `msg.sent` and marks the recipient wake-pending. Nothing
   native happens before that commit. The sender is the caller, or the address `--from` names,
   configured or not. See [send a message](messages.md#send-a-message).
2. It then attempts at most one [wake](#wakes). The wake outcome never changes the message.
3. The recipient's `msg inbox` lists every open message with its body and records each `sent`
   one as `delivered` in one `inbox.read` event, which also clears the recipient's pending and
   outstanding wake. A read with nothing new writes nothing.
4. The message stays open until its recipient closes it with `msg close` (`handled`, or
   `superseded` with `--superseded-by`) or `msg close --continue`. Closing a message that is still `sent`
   also records its collection.

`msg inbox --peek`, `msg show` and `msg history` read without recording anything; see
[read and close messages](messages.md#read-and-close-messages). A send with a
[key](messages.md#message-keys) gets a derived ID, so a retry returns the stored original. Repeating
an identical close is a no-op; any other change to a closed message is `already-closed`.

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

Use `msg close ID --continue TARGET --evidence REF` once the recipient has collected the original
(`message-collect-required` otherwise) and the remaining action has a live home:

- `work:APP:WORK_ID`: started, unfinished work, whoever started it;
- `question:ID`: a pending question;
- `message:ID`: an open successor that links the original as `message:ID` or `reply:ID`.

Anything else is `message-transfer-target-not-live`. The close event records the destination, its
owner and the evidence. When the destination belongs to another role, pass `--acceptance` with a
message from that owner to the recipient, sent after the original and collected by the recipient,
whose links include `event-kind:message-transfer-accepted`, `message:<original ID>` and the target
(`message-transfer-acceptance-required` otherwise). An identical retry after closure is a no-op.

## Wakes

A wake carries no message payload: it is a fixed [notice](messages.md#wake-notices) telling the
role to collect its inbox, and it grants no authority. One adapter per harness delivers it to the
role's current binding:

- Claude: the role's [wake file](messages.md#wake-files) advances by one, and the
  [wake channel](messages.md#wake-channel) serving the role announces it, whichever conversation
  the role is bound to. When the role's [channel status file](messages.md#channel-status-file)
  names a server that runs code other than the package installed at its `dist/cli.js` (the
  version in the `package.json` beside it, or the file's digest, differs), the wake is `guarded`
  with `channel-server-stale` and the wake file is not advanced, except in the first minute after an
  install for a server that [replaces itself](messages.md#replacement-after-an-install).
- Codex: one control-socket `thread/queue/add`, with a receipt at `wake/codex/<wake-id>.json`
  in the state directory. Definitive outcomes also keep a compact proof in the journal. Once the
  completion is stored, the wake removes its receipt and the receipt's `.lock`: nothing sends that
  wake again, and a later read of it uses the journal proof. An `ambiguous` wake keeps both.

A wake is attempted only when the recipient is wake-pending, has `sent` messages and has no
outstanding wake for its current binding that covers them. An outstanding wake covers a later
original whose sender already sent one of the originals that wake was claimed or coalesced for.
An original from any other sender, or any original while a Claude role's channel server is
stale, gets a new wake, which becomes the outstanding one. A generated work notice whose block or ready transition
is no longer current does not count as a `sent` message here. The store then checks, in order:

1. The registry: an unregistered (`recipient-unregistered`), held (`recipient-held`: `ownership`
   not `active`, or `phase` `held` or `source-held`) or unbound (`recipient-unbound`) recipient
   gets no wake. A registry that cannot be read guards the wake with the code a command would
   refuse with: `registry-missing`, `registry-invalid`, `registry-role-unconfigured` or
   `registry-unavailable`.
2. The [workspace wake pause](#workspace-wake-pause).
3. The store guard, `questionHoldGuard`: a pending question owned by the recipient
   (`recipient-question-pending`) or an active hold on the recipient's role or app
   (`recipient-hold-active`) withholds the wake. A handoff hold does not withhold a wake to the
   handoff's target harness.

The guard is checked when claiming a wake and again before native delivery. For Codex the queue
path also checks that the binding has not changed (`recipient-binding-changed`), that the thread
takes direct input (`input-unavailable`) and waits on no question or approval
(`state-unavailable`), and that no earlier notice for the role is still queued
(`native-notice-already-queued`, or `native-notice-queue-*` when the queue cannot be read). A
refusal is logged as `guarded` and leaves nothing outstanding.

In a standalone project, whose one app is at `.`, a Codex wake first reads the bound thread. When
that thread is archived, the wake looks for exactly one live root thread in the role's working
directory, its app's directory ([role directories](configuration.md#role-directories)), with the
archived thread's name and native project membership that takes direct input, rebinds the role's Codex conversation to
it under a revision-checked registry write and wakes it. Project membership comes from the exact
predecessor read or its verified archived inventory row. The complete inventory may contain other
projects; only candidates in the predecessor's project count. Ungrouped predecessors match only
ungrouped candidates. A contradictory read and archive membership guards recovery. Any doubt leaves the binding unchanged and
guards the wake with a `codex-*` reason, such as `codex-replacement-missing` or
`codex-replacement-ambiguous`: `codex-inventory-unverified` when the control connection or a thread
listing fails, `codex-control-socket-invalid` for an invalid socket path, `codex-project-unverified`
when the working directory cannot be read and `codex-replacement-write-conflict` when the registry
changed or is locked. Any other error is not a guard: it fails the send with its own code.

An inbox read clears the outstanding wake on either harness. A `guarded` or `failed` wake leaves
nothing outstanding, so the next stored original attempts one new wake. An `accepted` or Codex
`ambiguous` wake stays outstanding until the recipient reads its inbox. An adapter error raised
before anything reaches the harness is `failed`, with its cause as the reason: the refusal code,
`wake-error-CODE` for a system error such as `wake-error-enoent`, else `wake-error`. Only a Codex
error after the queue request may have gone out is `ambiguous`. A claim with no completion after
10 minutes belongs to a process that stopped: the next wake attempt for the role records it as
`failed` with `wake-claim-abandoned` and wakes again. An original covered by an outstanding wake
records `wake.coalesced`. A rebind leaves the earlier binding's outstanding
wake unmatched, so the next send wakes the new binding once.

Answering or cancelling a question, releasing a hold, and completing or cancelling a handoff each
attempt one guarded wake of the affected role, since the write may clear its last guard. When that
wake is deferred and originals are still unread, the result reports their count as
`wake.inboxPending` with the command to run. A wake never answers or clears a question or hold.

`msg show ID` reports a message's wake evidence: reason codes and safe references, never native
payloads.
[`store prune`](commands.md#store-prune) removes leftover Codex receipts and
locks once their completions are stored.

### Wake failure reports

Each failed wake counts toward its recipient's streak since its last inbox read, and so does each
guarded wake except one withheld by the recipient's own pending question
(`recipient-question-pending`), a hold on the role or its app (`recipient-hold-active`) or a
[workspace wake pause](#workspace-wake-pause) (`workspace-wake-paused`), which are expected to
wait. When the streak reaches 3, the watchdog stores one message to the
[report recipient](configuration.md#wake-failure-reports), the default role of the app at `.`. It
names the role, its latest 20 wake IDs and up
to 20 of its unread message IDs, and links them as `role`, `wake` and `message` with
`event-kind:wake-failure-report`. The message ID derives from the role and its last inbox read, so
later failures in the same streak store nothing; the role's next inbox read starts a new streak.
The store then attempts one guarded wake of the recipient.

The recipient's own failed wakes are never reported to itself.

## Workspace wake pause

`wake pause` waits for in-flight automatic wakes, then writes the marker
`workspace-wakes-paused.json` in the state directory and `wake resume` removes it. Each prints
`{"schema": 1, "paused": BOOL}`, and [status](commands.md#status) reports it as `wakes.paused`. While paused, messages still commit and recipients can
read their inbox, but new wakes are withheld as `workspace-wake-paused` and the
[wake channel](messages.md#wake-channel) announces nothing until `wake resume`. The pause preserves
registry bindings and holds. An unreadable marker reads as paused. Codex input accepted before the
pause stays in the native queue.

## Questions, holds and decisions

### Questions

- `question open --title TEXT` records a pending question owned by the calling session's role,
  with its harness and conversation. Without an ID it gets the next `q-<role>-<n>`, with `/` and
  `_` in the role key written as `-` (`q-archies-dog-walks-tech-3`). Reopening an ID with the same
  owner, title, work, message and options is a no-op (`duplicate: true`); any other reuse is
  `id-conflict`.
- `question answer Q [--work W] --text T [--by user|ROLE] [--supersedes Dk]` records the exact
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

The owning role, from any binding on either harness, or the operator answers, links or cancels a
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

`question list` and `role join` report recorded questions independently of native prompt visibility.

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

- `APP/ROLE` holds that role. A hold on the caller's own role has scope `role`; on another role,
  `role:<ROLE>`.
- `APP` holds every role of the app, scope `app:APP`, including roles added to the app's
  configuration after the hold was set.
- `APP:WORK_ID` holds one work item of a configured app, scope `work:APP:WORK_ID`. A work target
  always names its app, because a bare slug is an address.

An unknown app or role in an address, or an unknown app in a work target, is `address-unknown`.
Without an ID the hold gets the next
`h-<owner>-<n>`, with `/` and `_` written as `-` (`h-archies-dog-walks-tech-1`). Setting the same
ID again with the same owner, scope and reason while it is active is a no-op; any other reuse,
including after release, is `id-conflict`. `hold release HOLD_ID` releases a hold for its owner or
the operator (`not-owner` otherwise); a repeat is a no-op.

A role or app hold withholds wakes to each role it holds. `work start` refuses an item that a hold
covers (`work-held`): a role hold covers the items its role owns, an app hold every item of its
app, and a work hold its item. Releasing a hold attempts one guarded wake of each role it held.

A hold whose app, role or item no longer exists holds nothing. `hold list` without an address still
lists it, and its owner or the operator can release it.

### Lists

`question list [ADDRESS...]` and `hold list [ADDRESS...]`, with their `--state` filters, take no
caller and print `{schema, questions}` or `{schema, holds}` in recording order. An address selects
the questions owned by, or the holds owned by or holding, those roles; `APP` selects every role of
the app, and so its app holds. An answered question carries its answer, its latest projection
outcome and its decision. An absent store reads as empty.

## Sessions and handoffs

`role join [ADDRESS]` runs at a session's startup or resume:

- A role with no conversation on its effective harness is bound to the session, which makes the
  session's harness the role's harness. Without a registry, this writes the first one. The record
  stores no directory: the role works in its app's directory
  ([role directories](configuration.md#role-directories)).
- A session already bound to the role resumes. A session bound to another role is
  `caller-bound`; a role bound to another conversation is `role-bound`.
- A Claude role cleared with `/clear` is rebound (below).
- `role join ADDRESS --replace` takes over a role bound to another conversation on the session's
  harness, for a session that has ended: it writes the session's ID under the registry revision it
  read and adds `replaced` with the old ID and the new `revision` to the output. The role must not
  be held (`session-held`) or in an open handoff (`role-in-handoff`); a role on the other harness
  is `replace-other-harness`. Nothing checks that the old conversation has ended; from then on
  the fence refuses it.
- A session on the target harness of an open handoff that moves the role is registered as the
  role's conversation on that harness and recorded as the handoff's target (`handoff.target`,
  with `replaced` when `--replace` took the target over). Its session starts at
  `handoff complete`.

Without an address, `role join` resumes the session's existing binding or applies the `/clear` rebind
(`caller-unbound` otherwise). A role whose phase is `held` or `source-held` is refused
`session-held`. A started session appends `session.started` (role, harness, native ID and CLI
version, plus `replaced`, the previous conversation, after a `/clear` rebind or `--replace`) and
prints the binding, the registry revision, phase and ownership, counts of pending questions, active
holds and open messages, and the role's open handoffs. `bound` is true when the command wrote the
binding. `role join` also overwrites the managed skills in `.agents/skills/` in the app's
directory in its primary checkout from the installed kit, creates the project link `.claude/skills` when it is missing and reports what it changed as
`skillSync`. It does this before writing the registry or the store, so a wrong skill layout or a
failed install refuses the join and leaves no binding or session. The kit keeps no role checkpoint; a session rebuilds its
state from `git worktree list`, `work list`, `status ADDRESS` and the reasons of blocked items.

### Rebind after /clear

A Claude `/clear` starts a new conversation ID, which the fence refuses as `caller-unbound`. Run
`role join` first after `/clear`. It rebinds the role only when every condition holds:

- `CLAUDE_CODE_SESSION_ID` is a canonical UUID, and exactly one transcript
  `<projects>/*/<id>.jsonl` exists, where `<projects>` is `$CLAUDE_CONFIG_DIR/projects`, else
  `$HOME/.claude/projects`.
- The transcript header (records before the first `user` or `assistant` record, within 64 KiB)
  holds exactly one `derived-from` record for the caller whose single `sessions` entry has `type`
  `claude_code_session`, `via` `clear` and a valid `id`. Fork and resume lineage do not count.
- That `id` is the effective Claude conversation of exactly one role, which is not held
  (`session-held`) and in no open handoff (`role-in-handoff` with an address, else
  `caller-unbound`).

The rebind writes `roles.<role>.conversations.claude` under the registry revision `role join` read,
and appends the replaced ID to the role's [clear chain](registry.md#clear-chain); a
changed revision is `registry-conflict`. The output adds `rotation` with the old ID (`from`) and
the new `revision`.

### Codex reset rebind

`role rebind ADDRESS --from OLD_UUID --to NEW_UUID` records a `session.started` event with
`replaced` and key `session.started:rebind:NEW_UUID`. The registry's bounded `codexResetFrom`
chain records the old ID alongside the binding update, under the same registry revision check.
The exact source thread supplies its native project membership. The target must have the same
membership or be ungrouped, and both roots must match the role's checkout.
An exact retry can complete a missing event after an interrupted journal commit. If pruning
removed the receipt, it reuses the latest session for the current Codex binding. Questions keep their original native prompt thread and role-owned state stays intact.

### Mistral harness

Mistral roles use the same registry, handoff, work and inbox records. The native startup hook records one marker per live
Vibe TUI PID in `.coordination-kit/mistral-sessions/<pid>.json` with schema 1, `pid`, `startTime`
(decimal string), `nativeId`, `cwd`, `role` and `active` (Boolean). Ordinary calls verify the live
ancestor and checkout. Markers are published after a successful join; inactive markers retain
successful predecessors but convey no authority. A native UUID must identify
exactly one live active marker throughout caller verification and Mistral handoff completion. A bound Mistral recipient with clear guards records
`wake.guarded` with `manual-inbox-required`. This expected guard does not count toward the wake
failure streak. There is no native delivery attempt.

### Handoffs

A handoff moves roles from their current harness to the other one. Any caller opens, sends,
completes or cancels it, and a role's recorded target may also send and complete it; each role
records its own readiness, or another caller, including its target, recovers it.

| Step                                          | Caller                    | From state          | To state    | Effect                                                                                                                       |
| --------------------------------------------- | ------------------------- | ------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `handoff open --harness HARNESS [ADDRESS...]` | Any                       | none                | `preparing` | No open handoff may cover any of the roles (`handoff-conflict`).                                                             |
| `handoff ready [ADDRESS]`                     | Source session, or any    | `preparing`         | unchanged   | Sets the role hold `handoff-<id>-<role>`.                                                                                    |
| `role join ADDRESS`                           | Each role, target session | any open            | unchanged   | Registers and records the target conversation (`handoff-target-bound`).                                                      |
| `handoff send ID`                             | Any                       | `preparing`         | `sent`      | Every role ready (`handoff-not-ready`).                                                                                      |
| `handoff complete ID`                         | Any                       | `sent`              | `completed` | Every role has a target recorded in this handoff (`handoff-target-unbound`); switches them and starts each target's session. |
| `handoff cancel ID`                           | Any                       | `preparing`, `sent` | `cancelled` | Keeps every role on its source harness.                                                                                      |

- `handoff open` takes addresses, `APP` for every role of an app, or none for every registered
  role not on the target. Every role must be registered (`role-unregistered`) and not already on
  the target (`already-on-target`). New IDs are `ho-<n>`, numbered past every stored `ho-<n>`.
- `handoff ready` marks the role's one open handoff (`not-in-handoff` without one): the calling
  session's own role, or the addressed role. With an address, any bound session or the operator
  recovers a role whose exact source has ended or is verified safely parked. The `handoff.ready`
  and `hold.set` events name that caller as actor; the hold records its `handoff`. Without an address the calling
  session's own harness must be the role's source, and with one the role's effective harness
  (`not-source`). The hold withholds wakes while the role sits idle on its source.
- A target `role join` appends `handoff.target` `{id, role, nativeId, harness, replaced?}`. A second
  conversation is `handoff-target-bound` unless `--replace`. `complete` counts only these records,
  never a conversation left on the target harness by an earlier handoff, and appends each target's
  `session.started`.
- `complete` makes the target harness effective for every role and `cancel` restores each
  source, both under a revision-checked registry write (`registry-conflict`). Both release the
  handoff holds and wake each released role once on its effective harness.
- Repeating the current state, or a ready role's `handoff ready`, is a no-op; any other order is
  `invalid-transition` or `handoff-not-preparing`.
- `handoff show [ID]` prints the handoff, else the latest, with per-role ready times, targets and its
  holds; `handoff wait ID --until ready|sent|closed` polls it.

## Work records

Owner, scope and decisions stay in the work file, `<app path>/docs/work/<id>.md` on its
checkout's [default branch](configuration.md#remote-and-default-branch). The store holds each
item's live progress, keyed by app ID and work ID. Commands take `APP:WORK_ID`, or a bare ID in
the app holding the working directory or the only app (`work-app-required` otherwise). See
[work files](work-files.md).

The owner is the front-matter `owner`, one role of the app (`APP/ROLE`, or `APP` for a single-role
app); else the app's only role (`owner-unresolved` in an app with several roles). The owner or the
operator writes (`not-owner` otherwise). The work file is read from the checkout's local default
branch (`work-file-missing` when absent, `work-file-invalid` when it is not a regular file, lacks
valid front matter or names another ID, or Git cannot read it, with the cause as its `reason`).

| Verb                                       | Event            | Rule                                                                                                                    |
| ------------------------------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [`work start`](commands.md#work-start)     | `work.started`   | Status `proposed` or `approved` (`work-not-open`), no covering hold (`work-held`). Another parent is `parent-conflict`. |
| [`work block`](commands.md#work-block)     | `work.blocked`   | Not finished. A named owner must be a registered role (`owner-unregistered`).                                           |
| [`work unblock`](commands.md#work-unblock) | `work.unblocked` | Clears the open block.                                                                                                  |
| [`work ready`](commands.md#work-ready)     | `work.ready`     | Started (`work-not-started`), not blocked (`work-blocked`), not finished, and its AI review passed when required.       |
| [`work verify`](commands.md#work-verify)   | `work.finished`  | See [verify and close](#verify-and-close).                                                                              |
| [`work cancel`](commands.md#work-cancel)   | `work.finished`  | The work file says `cancelled` (`work-not-cancelled`).                                                                  |

Reasons and references are single lines and refused when secret-shaped (`secret-shaped-text`).

A new block naming a role sends that role a notice, and a child becoming ready sends its parent's
owner a notice. The transition and its notice commit together, then one guarded wake follows. A
repeated transition writes nothing.

### Verify and close

`work verify WORK` closes a `done` item once it is released and a `superseded` item once a
successor names it; see [work verify](commands.md#work-verify).

The `work.finished` payload is `{repository, id, owner, sha}` for `done`, where `repository` holds
the app ID and `sha` the released commit; it adds `status` for `cancelled`, and `status` and
`successors` for `superseded`. A record's `commit` is that `sha`. A record's `state` is `finished`, else `blocked`, else `ready`, else `started`, else `recorded`.
`work show` prints the owner, the work file's status and title, the record or null, and the
covering holds. `work history` prints the item's events in order.
