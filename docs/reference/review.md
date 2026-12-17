# Review route, scheduled review and the Claude channel

Scheduled review routing, the Delivery Kit runner seam, stored briefs and Claude wake delivery.

## Review route

Use schema 3 for a direct Coordination Kit route. Keep `route.json` in the
[workspace state directory](configuration.md#state), normally `.coordination-kit/`.
For a standalone repository, use the configured project ID as the host:

```json
{
  "schema": 3,
  "state": "active",
  "host": "ansible-ctrl",
  "recipient": "maintainer",
  "targets": []
}
```

- The host is the standalone project ID or a configured workspace app ID.
- The recipient must resolve to a registered role. For an app, it can be a role configured
  on that app or in `sharedRoles`. Standalone projects use roles from their project config.
- Additional targets are distinct configured roles. An active route excludes its recipient
  from the target list. A direct route can have no additional targets.
- A held route prevents scheduled review delivery. A held shared route also defers events
  addressed to its recipient.

Existing shared schema 2 routes get their recipient from the app's
[reports configuration](configuration.md#app-delivery-kitjson). Upgrade all route readers to a
version that supports schema 3 before editing an existing route.

## Run one review

A standalone project or shared app with an active [review route](#review-route) can run a
review directly. Pass the route’s host as `--app`:

```sh
ck review deliver --app ansible-ctrl --slot "$(date -u +%Y-%m-%dT%H:%M:00Z)"
```

Use the workspace’s pinned CLI and a whole-minute slot. A repeat with the same app and slot
returns the recorded result. Use `review show --app ansible-ctrl` to inspect a stored brief.

## Use an external scheduler

Configure the scheduler to call the pinned CLI for the route’s host. Pass the scheduled
occurrence as a whole-minute ISO 8601 timestamp with a UTC offset. Use the same value if
the scheduler retries the occurrence.

```sh
workspace_root=/absolute/path/to/primary-checkout
coordination_cli=/absolute/path/to/pinned/dist/cli.js
node "$coordination_cli" --root "$workspace_root" review deliver \
  --app "${review_host:?}" --slot "${scheduled_slot:?}"
```

Set `review_host` to the route’s host and `scheduled_slot` from the scheduler’s trigger metadata. Run as the workspace operator with
access to the workspace state and the configured harness endpoints. Inspect the JSON result’s
`status` and `reason` as well as the exit code. Assign each route one scheduler so retries and
missed occurrences follow that scheduler’s policy.

## Scheduled review seam

The caller selects the slot. In a workspace using Delivery Kit, its runner reads the clock,
chooses a configured `wakeMinutes` slot and invokes the same command. Coordination Kit owns
brief creation, guarded wakes and the slot result. It starts no scheduler.

### CLI seam

`coordination-kit --root R review deliver --app A --slot S` stores the [brief](#stored-brief)
for the slot that starts at `S`, an ISO 8601 instant with an offset on a whole minute. It prints
exactly one stdout line, shown expanded here:

```json
{
  "schema": 1,
  "kind": "review-deliver",
  "appId": "A",
  "slot": "S",
  "status": "delivered",
  "reason": null,
  "detail": "TEXT",
  "cli": { "version": "VERSION", "distSha256": "HEX" }
}
```

`coordination-kit --root R events ingest --app A` ingests the runner's `events.jsonl` into the
store and prints the same keys with `kind` `events-ingest` and the counts `delivered`, `held`,
`ingested`, `quarantined` and `completed`; see [runner events](store.md#runner-events).

Both commands use `--app A` and return `appId`. The runner calls them as [operator commands](store.md#operator-commands). Workspace routing,
recipient bindings and runner controls still apply.

- `status` is `delivered`, `deferred` or `skipped`.
- `reason` is `null` for `delivered`, otherwise a token from `REASON_TOKENS` (below).
- `detail` is free text for the runner's log.
- `cli` is the running package version and the sha256 of the `dist/cli.js` bytes, the same as
  `coordination-kit --version --json`. From source the digest is 64 zeros.

Exit status is 0 for every typed result, 2 for a usage error (a missing or invalid required option,
or an unknown app) and 1 for a failed precondition or internal failure. An internal
failure prints nothing on stdout and one `coordination-kit:` line on stderr; the runner reports
it, a timeout or unparsable output as no delivery claimed, with the `cli-error` token.

| Token                   | Meaning                                                                |
| ----------------------- | ---------------------------------------------------------------------- |
| `route-unavailable`     | The review route is invalid; the route owner must fix it.              |
| `recipient-unavailable` | The route recipient is not a registered role.                          |
| `recipient-busy`        | Another call holds the game's review lock, or ingest is locked.        |
| `in-flight`             | Ingest holds an unterminated last line until the runner terminates it. |
| `question-pending`      | Reserved for a question guard.                                         |
| `held`                  | The route is held: no review.                                          |
| `receipt-ambiguous`     | Reserved for an unknown previous outcome; it is never resent.          |
| `already-delivered`     | The slot's brief was already stored.                                   |
| `nothing-due`           | This game does not host the route, or there is no route.               |
| `no-events`             | The event log has nothing new.                                         |
| `cli-error`             | The runner's token for a failed CLI call; the CLI never prints it.     |
| `outbox-unreadable`     | The ingest cursor cannot be read, so nothing is consumed.              |
| `compaction-reserved`   | A manual compaction reservation is deferring journal writes.           |

`review deliver` records each typed result at `review-deliver/<app>/<slot>.json` under the
configured Coordination Kit state root, or under the workspace state directory by default.
The reader also accepts receipts in the app’s legacy bus directory. Shared workspace callers use the bus
`unblock/review-deliver/deliver.lock`. Standalone uses a lock beside its receipts. Contention returns `deferred` with `recipient-busy`.

The filename uses the slot start in epoch seconds. A repeat for the same app and slot returns
the recorded `status`, `reason` and `detail` with the current CLI identity. An unreadable receipt
or conflicting receipts for the slot cause an internal failure.

A successful review writes a schema 2 receipt with the exact journal brief hash after wake
processing finishes. The receipt proves that
the call finished processing its wake plan. Message handling is tracked by the inbox. A retry
verifies the hash against the selected journal and returns the original result without another
wake. An absent or mismatched brief behind a recorded reference is an internal failure.

Results without a verified brief use full schema 1 receipts. For compatibility and rollback, see
[review receipts](../guides/upgrading.md#review-receipts).

A write refused with `compaction-reserved` leaves the refusal out of the recorded review
results. The CLI can retry that exact slot after the reservation ends. Compatible Delivery Kit
runners automatically retry this typed deferral. A generic interruption requires an explicit
call for the same slot before a newer brief is stored. Refused ingest leaves the files and cursor at
their previous position for the runner's next ingest call. Journal keys deduplicate any
records committed before the refusal.

An abort observed before review processing starts exits 1 without writing a brief or printing
a result to stdout. Once processing starts, the call can finish after SIGTERM. If the process
exits after committing a brief and before recording the result, the stored brief can support
the [same-slot recovery](#stored-brief) below.

### Library seam

`@andornaut/coordination-kit/build/review` exports `deliverReview(options, layout, game, slot,
signal?)`, which returns the typed result above without `cli`, `storeReview`, `composeBrief`,
`showBrief(context, layout, selection)`, the route readers and `REASON_TOKENS`. `options` carries
the store `clock` and the `env` for the brief's wakes. `coordinationEmit(context, layout, game,
project)` stores explicit events as messages from `delivery-kit` to the game's
`reports.recipient`.

## Stored brief

`review deliver` resolves the route as above: no route, a route this game does not
host, a held route, an invalid route and an unregistered recipient give the same typed results.
A slot with a recorded result returns at once. Otherwise, a stored brief can resume its wake
plan without repeating the survey. When there is no brief, before any store write, the review
surveys every registered role under one registry revision. It uses one read-only Codex control
connection (`CODEX_CONTROL_SOCKET`, else the managed socket) and a 256-call budget and deadline.
When there are worker parents, the question phase leaves at least 96 calls and eight seconds
of the collection budget for worker evidence. A question timeout ends the question phase.
Worker inventory gives every active and archived stream a chance at its first page before
reading continuations when that stream needs a fresh scan. Active streams are read each slot.
Archived inventory can resume a bounded same-parent cursor or reuse a census for up to four
hours, freeing calls for children with new, changed or unverified turns. Inventory keeps the
last quarter of the worker phase for newest-turn reads and uses at most half the worker calls
when that leaves room for the first pages. Each
worker RPC has up to 200 ms within the existing stage and phase limits. An individual timeout
leaves other worker reads eligible while the shared budget permits.
For each eligible role it checks the exact bound recipient's question history and verifies
worker lineage under that role's native parent. The structured record includes exact validated
Codex parent and child IDs under the observed registry revision. An unreadable child gets no
lineage proof. The review's lineage is a report; it does not admit a caller. A
[Codex worker](store.md#codex-workers) is verified when it writes. Held, unsupported, unbound and
unreadable roles retain an explicit coverage reason. The read-only
[decision marker](registry.md#decision-markers) lookup uses the recipient's game bus, or the
review host bus for shared roles.

The review records store decisions and pending store questions separately from local decision
markers, native history and current prompt visibility. `decisions.pending` lists the canonical
question ID, owner and linked work. Use `question list` for the question's wording and options.
`decisions.answers` contains the latest durable answer reference per owner, including legacy
numbered answers and answers waiting for a work item. The answer text stays with the question.
Compaction preserves the question and answer events with their exact actors and contents.

The native collector can verify an exact owner-attested question and reply that
both survived in the newest retained history after compaction. That evidence leaves overall
history partial. A marker without a question index can prove an answer only to an item that
contains a single question. Native pending references retain the turn, item and question index
and identify their source as `owner_pending_attestation`. Current display remains a separate
observation.

The Codex App Server delivers `item/tool/requestUserInput` to the client. Its
`serverRequest/resolved` event can follow a response or turn cleanup, and timeouts can trigger
automatic resolution. The read-only review methods expose history and coarse thread state.
Exact display and explicit user response require evidence from the client handling that request.
[Codex App Server reference](https://learn.chatgpt.com/docs/app-server#toolrequestuserinput)

Claude Code `AskUserQuestion` hooks observe invocation and completion. A hook can also supply
answers programmatically. Exact display and explicit user response require evidence from the
interactive client or the SDK host presenting the question.
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks#tools-that-require-user-interaction)

Current prompt visibility remains unknown without that client evidence. Follow the
[owner-bound prompt workflow](store.md#native-prompt-presentation-and-recovery) to recover a
specific question. The brief counts the shared visibility limitation once. The exact
per-role reasons and history remain in `review show`. In new `review show` records, `native.questions[].decisionMarker`
reports the local marker's structural state. Invalid markers include a reason and, for incomplete
resolution references, the invalid required field names. The diagnostic contains no marker
values or answer text. A null diagnostic means the marker was not inspected.

The review counts active [user policy holds](store.md#user-policy-holds). `review show` includes
their exact target, issuer and approval evidence as recorded for the slot.

The review reads ready handoffs from existing store work records. Each ready item identifies its
recorded owner and exact linked parent, including a parent whose work record is still unavailable.
Blocked and finished work do not appear as ready handoffs.

The review stores one canonical `review.brief` record per (game, slot). Its stable ID
derives from (game, slot). A repeated call uses the recorded `delivered` result, including
the brief ID, open count and exception count, even without the per-slot result file.
Read routine review results with `review show`. A new actionable exception with no
registered direct owner sends the route recipient a short notice linking to the exact
original or work item and the review record. Idle reviews create only the review record.
Earlier inbox messages containing full review briefs remain readable.

The one-page brief (60 lines, 4096 bytes) labels unread originals, delivered originals awaiting
disposition and retained originals. It puts newly observed pending questions first, followed by
recorded delivery failures, failed wakes, overdue retained messages and handoffs still ready
since the previous review.
The comparison uses the previous available brief for the same app. A continuing handoff matches
the repository, work ID and READY timestamp. READY supplies no deadline. Failed wakes describe
recipient wake attempts. Delivery failures cite failed or timed-out gate, push, CI or deployment
events recorded between this brief and the previous one. These lines cite the exact event IDs
and leave the structured receipt unchanged.

Stalled and overdue originals each take one line per recipient with the count, oldest ID and age.
Repeated native visibility exceptions with the same kind and reason share a line with a role
count. Coverage totals and recipient counts follow exceptions as space allows. Use the linked
`review show` command for the full inventory, including individual roles, exact IDs and reasons.
The ordering and grouping apply only to the rendered body.

- `store-question-pending`: a question still pending in the store, with its exact ID and owner;
- `question-pending`: an owner-attested pending question in a Codex role's latest-turn history,
  with its turn, item and question index. Confirm it in the owning conversation;
- `question-unknown`: an unresolved native question or prompt-visibility check, with its reason
  code. Routine held and unsupported roles appear in the detailed coverage;
- `work-ready`: a ready store work item with its owner and linked parent, when recorded;
- `worker-failed`: a verified failed latest child turn of a Codex worker parent, reported once per
  game;
- `worker-unknown`: incomplete worker coverage for a Codex parent, with its reason and a partial
  coverage label when the brief retains verified child reads;
- `channel-unresolved`: an active Claude role (effective harness `claude`, not held) whose
  [channel status file](#channel-status-file) is missing (`no channel status`) or names a
  conversation other than the role's current binding (`channel on <first 8 characters>`). A
  missing file means no channel has resolved the role, so its wakes are written but not
  announced; a different conversation means the channel that wrote it has not followed the
  rebind, such as a server that has exited;
- `channel-unknown`: an active Claude role whose channel status file or directory cannot be read
  or is malformed (`channel status unreadable`). The review still stores the brief;
- `stalled`: a message still `sent` or `delivered` that was open at the game's previous brief,
  that is, open across two distinct slots. Each exact ID is compared with the previous brief's
  stalled IDs. New stalls appear first with `newlyStalled: true` in the detailed record, and the
  brief line counts them. Each detailed record carries the original's `sentAt`.
- `retention-overdue`: a retained original open across two distinct slots whose declared next
  boundary is due, so the recipient can reconcile the original with its owner. Recognized deadlines are a timezone-qualified
  ISO instant, `Next scheduled review, <instant>`, and `Next scheduled review`, which is due at the
  first recorded slot after retention. `msg retain --until ISO_TIMESTAMP` and
  `msg retain --next-review` record these boundaries explicitly. Other text remains valid for
  dependencies and holds. The recipient retains control of the original and any hold. The
  detailed record keeps each original's owner, reason and boundary.
- `unconfirmed`: an imported uncertain delivery the recipient has not closed;
- `wake-failed` and `wake-ambiguous`: an outstanding wake with that outcome;
- `wake-guarded`: a wake-pending recipient whose last wake a guard refused;
- `wake-question-guarded`: starvation, a role whose own pending store question withheld a
  send-time wake (`recipient-question-pending`) for an original that is still unread. It names the
  role, the pending `question`, and the oldest such original as `id` with its `sentAt` and age.
  Every recorded attempt for the unread originals counts, so a later review wake or a send that
  coalesced behind it does not hide the question. The role's last `wake-guarded` line for the same
  question is left out.

`counts.wakes.guarded` counts each role a guard withholds: its last wake refused while it has no
outstanding wake, or a `wake-question-guarded` role. `counts.wakes.questionGuarded` counts the
`wake-question-guarded` roles, and the Wakes line names that subset. Earlier briefs lack
`questionGuarded`.

The existing brief includes the counts of newly stalled originals and newly overdue retention
boundaries. Continuing cases and exact original IDs stay visible in the detailed review.
The brief commits the proposed wake recipients with actionable unread originals and their
outstanding wakes. For each role the review commits an idempotent wake rearm before calling its
harness adapter, as for [store wakes](store.md#wakes). A newer outstanding wake stays in place.
A pending question does not withhold this wake. Role holds, policy holds and the Codex native
input check still do, and a Codex wake still queued from earlier is not duplicated. A
secret-shaped brief omits question titles.

If the review stops before recording its result, retrying the same slot can wake planned roles
that have no durable rearm. The rearm alone is enough to exclude a role from retry, even if its
native outcome is unavailable. A newer brief for the game, a changed route recipient, or a
legacy brief without a wake plan leaves no work to resume. The runner still owns cadence.
The plan is an optional brief field. The rearm uses the existing `wake.rearmed` journal event
with a slot-specific key. An older CLI can still return the brief result.

`coordination-kit --root R review show [--app A] [--slot S]` prints the recorded brief for the
slot, or the latest one, as one JSON line with `kind` `review-show`, the app ID, slot, recipient,
message ID, recording time, result, counts, every exception, the open message IDs and the body.
The ordinary CLI uses current public role addresses in the recipient, generated
summary and structured role labels. Stored receipts and historical message
bodies retain their recorded contents.
New briefs include `decisions` with store references and `native` with per-role evidence and the
registry revision. `native.workers[].coverage` is `complete` for a complete bounded survey,
`partial` when the survey is incomplete but includes verified child reads, or `unavailable` when
the survey is incomplete and has no verified child reads. Treat unread portions of the inventory
as unknown. The existing `status: "unknown"` and `counts.native.workers.unknown` include
all incomplete surveys. `counts.native.workers.partial` counts the verified partial subset.
Earlier briefs may lack these coverage fields. `counts.native.workers.newlyReportedFailures`
counts failed turns first reported in this game. Later observations of the same failed turn remain
in `counts.native.workers.failed` and structured detail.

The worker survey orders currently inventoried children after the preceding brief's
`native.workers[].cursor` for the same role and exact native parent, wrapping at the end
before applying the 100-child limit. The optional cursor records the last attempted
newest-turn read. A slot with no attempts preserves its same-parent position. An older brief
can seed the position from its last verified child when the lineage is exact and sorted.
The cursor orders that parent's inventory only. Same-parent `progress` carries the bounded
archive census and recent observations over the existing review slots. Archived-only candidates
need a fresh native lineage check before reading a turn. `previouslyVerified` lists earlier
child observations separately from this slot's `lineage`, failures and gaps. A prior observation
leaves current coverage unresolved.

`native.workers[].inventory` reports active and archived page counts and coverage, known children
(`discovered`), successful current newest-turn reads (`observed`) and the difference
(`omitted`). `previouslyListedChildIds` identifies children known only from the archive census.
`unvisitedChildIds` lists up to 100 known candidates beyond the per-parent visit cap.

`native.queues` records per-role native queue metadata separately from the
durable `unread` originals. Codex uses the read-only `thread/queue/list` request
for each eligible parent and its freshly verified live workers. Each target
reports complete, partial or unavailable coverage, with an exact count only
for complete reads. Partial reads retain the number seen on verified pages
and the reason coverage stopped. Refusals include the request method and a
known RPC code when available. The bounded queue phase leaves the question
and worker collection budgets intact. Claude reports queue inventory
unavailable because its supported session and channel reads expose no queue.
The brief never records native queue text or changes delivery, collection
or handling based on these reads. Earlier briefs may omit queue metadata.

`native.channels` lists each active Claude role's channel `status`
(`current`, `stale`, `missing` or `unreadable`), its `binding`, the recorded `conversation`,
`pid`, `startedAt` and `version`, and `counts.native.channels` counts each status. The `unread`
list preserves the slot's exact passive snapshot with the recipient, original ID and wake
evidence. Recipients can read current unread status with
`msg inbox --peek`. Earlier briefs retain their original survey scope and may lack these fields.
A missing brief exits 1 with `brief-missing`.

## Wake files

A wake tells a Claude session that messages wait, without carrying them. Each role has one file,
`<stateRoot>/wake/roles/<role>.json`. The [state root](configuration.md#state) defaults to the
selected workspace state directory. A game role's file is `<game>/<role>.json` under `wake/roles/`.

```json
{ "schema": 1, "seq": 3, "role": "game-coordinator", "count": 2 }
```

`seq` increases by one per write. The compatible file format keeps the unread
`count`, while the channel notification gives the inbox command without a count.
`writeWakeFile` replaces the file atomically under a per-role lock and refuses a
torn file, whose seq is unknown.
`msg send` writes it for a Claude recipient, at most once per outstanding wake, and the
scheduled review writes it once per review while originals stay unread
([store wakes](store.md#wakes)). Because the file is keyed by role, a rebind changes nothing for
the channel. A Codex recipient's wake is one guarded control-socket queue add.

## Claude channel

`coordination-kit claude channel` is the stdio MCP server the recipient session launches.
See the [channel configuration example](https://github.com/andornaut/coordination-kit/blob/v9.0.0/examples/claude-channel.mcp.json).
A session reads that configuration only at launch, and `/mcp` reconnect restarts the launch-time
command. A command that runs `node
<gc>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <gc> claude channel` stays the
same across kit releases, so an upgrade needs `npm ci` at the root and a reconnect, not a
relaunch.

After `notifications/initialized` the server polls its role's wake file. With
`--conversation UUID` the role is the one whose effective Claude conversation is that ID. Claude
keeps a channel's launch arguments for the life of the session, so a `/mcp` reconnect after a
`/clear` still names the old ID. When no role is bound to it, the channel follows the `/clear`
lineage forward: across every project directory under `$CLAUDE_CONFIG_DIR/projects` (else
`$HOME/.claude/projects`), the one `*.jsonl` transcript whose header proves a `derived-from`
record via `clear` from that ID, by the same rules as the
[rebind after /clear](store.md#rebind-after-clear). A successor can sit in another project
directory than its predecessor when the session reached the same working directory through
another path, such as a symlink. Only transcripts modified at or after the ID's own transcript
are read. If that descendant is bound to exactly one Claude role, the channel serves it;
otherwise it follows that descendant's own successor, for at most 16 steps. No descendant,
several, or a fork or resume lineage leaves it unresolved; it never guesses. While unresolved it
checks the binding on every poll and scans the lineage at most once a minute. Once resolved, the
role stays fixed when `session start` later rebinds it, so the running channel keeps announcing
the role's wakes. Each seq increase emits one channel notification with the
[fixed inbox notice](store.md#wakes) and
`meta` `{"kind":"wake","seq":"N"}`.
Increases between two polls coalesce into one notification, a seq is never announced twice and a
lower seq is never announced. A wake present when the channel starts is announced once, because it
may have been written while no channel was watching, and an absent file counts as seq 0. A
missing, torn or malformed file is skipped until a later poll. The server carries no message
payload. The recipient collects the originals with
`coordination-kit msg inbox --role ROLE --include-body`.

`CLAUDE_BIN` overrides the `claude` executable that `harness ready --harness claude` and `harness doctor` list.

## Channel status file

`claude channel` writes `<stateRoot>/channel/roles/<role>.json` when it resolves its binding.
The channel uses the same [state root](configuration.md#state) as wake files. It checks for
a replacement at most once a minute. A running channel updates the file only after verifying `/clear` lineage from its
previously proven conversation to the new binding. An unrelated replacement leaves the earlier
conversation reported until a channel connects for the new binding. On an update, `pid`,
`startedAt` and `argv` stay those of the running server. A game role's file is `<game>/<role>.json`
there. The role is the lookup key for `harness doctor` and the scheduled review:

```json
{
  "schema": 2,
  "role": "game-coordinator",
  "conversation": "UUID",
  "version": "6.0.0",
  "distSha256": "HEX",
  "pid": 4242,
  "startedAt": "ISO",
  "argv": ["/usr/bin/node", "/root/node_modules/@andornaut/coordination-kit/dist/cli.js", "..."]
}
```

A failed write never stops the channel. `harness doctor` reads it to report the loaded CLI; see
[the scoped doctor](registry.md#scoped-harness-doctor). The scheduled review compares its
`conversation` with the role's current binding and reports a missing, different or unreadable
file as a [brief exception](#stored-brief). A file shows that a channel resolved its role, never
that it is still connected.
