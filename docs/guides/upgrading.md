# Upgrading

## Coordination Kit 11.2

Standalone `init` now writes or refreshes the managed portion of the local
instructions and creates `docs/work/`. Use `init --preview` with your project
options to inspect the plan. Registration still uses `project register`.
Use `task work-file ID --write` to create a new approved work file in the chosen
checkout. The command continues to print the snapshot when called without
`--write`. See [standalone setup](getting-started.md#set-up-a-standalone-project).

## Coordination Kit 11.0

`loadProjectConfig` and `validateProjectConfig` accept `deploy.mode` `cloudflare` or `none`
and reject the retired `wrangler` value. This kit's own readers validate only `reports`, so
commands, scheduled reviews and event ingest accept either value.

Upgrade in this order:

1. Publish a Delivery Kit release that reads `cloudflare` and accepts Coordination Kit 11.
2. In each app, adopt that release and change `delivery-kit.json` to `cloudflare` in the same
   step.
3. Move the coordinator's Coordination Kit pin to 11.0 once every runner runs that release.
   An older runner that does not accept 11 defers reviews and event delivery.

## Coordination Kit 10.8

An explicitly approved one-time archive cohort can move eligible legacy bodies
out of active history. Legacy archival writes checkpoint schema 3. Upgrade every
reader and writer before activating the first archive. Existing operations and
ordinary schema 2 checkpoints continue to work until archival is used. Preserve
the exact activation receipt and independent restore for body retrieval. See
[legacy archival](../reference/store.md#one-time-legacy-archive).

## Coordination Kit 10.7.1

An approved one-time cohort can qualify a single handled legacy duplicate with
a verified recipient receipt and an intact worker-targeted survivor. Use
10.7.1 for planning, preparation and guarded activation of this cohort variant.
Standing policies and previous cohort formats keep their existing behaviour.
See [one-time closed-history compaction](../reference/store.md#one-time-closed-history-compaction).

## Coordination Kit 10.7

Use `store compaction-plan --policy ID --preview` to check standing-policy
eligibility before preparing an independent restore. A preview reports only the
observed selection. An eligible selection still goes through restore, replay,
preparation and guarded activation. See [standing closed-history policy](../reference/store.md#standing-closed-history-policy).

## Coordination Kit 10.6.1

Zero-floor compaction uses the store's sender verification for verified native
messages with worker labels and older Delivery Kit sends. Collection, recipient
closure and independent evidence still control eligibility. Replan with this
version before using the new selections. Existing policy revisions remain valid.

## Coordination Kit 10.6

A standing closed-history policy can use `--window 0 --min-age-days 0` to expire
eligible bodies on the first compaction pass after their last use. Explicit cohort
runs and existing positive-window policies retain their current rules. See
[standing closed-history compaction](../reference/store.md#standing-closed-history-policy).

Upgrade the compaction operator before recording or running a zero-floor policy.
Earlier readers replay the policy with a conservative 100-body floor. Use the
qualified version for every stage of zero-floor planning, preparation and
activation. Verify the body reductions on an independent restore before adoption.

## Coordination Kit 10.5

Scheduled review briefs add same-parent worker progress, per-stream inventory and earlier
verified observations. They distinguish failed children observed in a slot from newly reported
failures. The CLI can read stored briefs from earlier releases and keeps the review result and
runner cadence unchanged.

Reviews can verify exact owner-attested prompt and reply records that both survived compaction
in the newest retained history. They report the latest durable answer reference per owner in
`decisions.answers`. Live prompt visibility and wake guards remain separate. See the
[stored brief](../reference/review.md#stored-brief).

## Coordination Kit 10.4

One-time closed-history compaction can check `closedRequestReferences` on an approved legacy
import. It verifies the exact reference fields, the requests' owner closes and the original body
in an independent restore. Prepare and activate with the same verified CLI and cohort. See
[one-time closed-history compaction](../reference/store.md#one-time-closed-history-compaction).

New eligible request closes may add `sourceMessage` to the existing `request.closed` event.
New COMPLETE notices link the contributing runner events. These fields are additive. Existing
request and message identities, runner event format, cursor and schedule are unchanged. See
[requests](../reference/store.md#requests) and [runner events](../reference/store.md#runner-events).

## Coordination Kit 10.3 and 10.2

One-time closed-history cohorts can explicitly include qualifying superseded legacy imports.
10.2 adds the optional `legacyWorkerTarget` field, and 10.3 adds `legacyCompleteToken` for the
legacy body-token protection. Prepare and activate with a CLI that supports every field in the
cohort. Standing policy keeps its existing eligibility for those legacy records. See the
[cohort requirements](../reference/store.md#one-time-closed-history-compaction).

## Coordination Kit 10.1

Closed-history compaction can run under a standing policy that the user approves once, with no
cohort file or per-run activation approval. The one-time cohort mode, ordinary compaction and
existing formats are unchanged, and existing stores replay unchanged.

- New events `compaction.policy-set` (`approval`, `id`, `issuer`, `minAgeDays`, `revision`,
  `scope` and `window`) and `compaction.policy-revoked` (`approval`, `id` and `issuer`), written
  only by the workspace `store:maintain` binding. Their records are under
  `coordinator/compaction-policies/<id>/`. Earlier versions store and chain them without
  projecting them.
- New commands `store compaction-policy-set`, `store compaction-policy-revoke` and
  `store compaction-policy-list`.
- `store compaction-plan`, `store compaction-prepare` and `store compaction-activate` accept
  `--policy POLICY_ID` in place of `--closed-history`, `--cohort` and `--cohort-sha256`;
  activation then takes no `--approval`.
- Policy output additions: the plan adds `policy` and `cohort: {count, sha256}`, its recipe is
  `kind: "closed-history-policy"` schema 1, the schema 2 receipt adds `policy` and `cohort`, and
  activation reports the policy's approval as `approval`. New refusals are
  `compaction-policy-missing`, `compaction-policy-revoked` and `compaction-policy-changed`.
- The closed-history `replay.projections` summary adds the `compaction_policies` projection.

See the [standing policy runbook](../reference/store.md#standing-closed-history-policy).

## Coordination Kit 10.0

Filesystem compaction activates while writers keep writing. The user approves an exact selection
at a base head instead of a checkpoint at that head. Activation reserves the live head only for
its own duration, checks that the restore is an exact prefix of the live journal through the base
head, qualifies the selection again over the full history to the live head and selects the
checkpoint built there. Events after the base head stay unreduced. Preparation takes no
reservation. Checkpoint, fence, selector and reservation formats are unchanged, and existing
stores replay unchanged.

- The prepare receipt moves to schema 2: `baseHead`, `cutoverId`, `evidenceDigest`, `id`,
  `registryRevision`, `restoreDigest`, `restored`, `schema` and `selectionDigest`. It drops
  `digest`, `head`, `reservationId` and `reservationNonce`. `selectionDigest` binds each selected
  message's ID and body SHA256 and each routine event's sequence and hash.
- Activation refuses a schema 1 receipt with `compaction-receipt-unsupported`. Prepare a new
  receipt with 10.0 and obtain approval for its ID. Release any reservation a 9.x prepare left
  with `store compaction-cancel` first; activation otherwise refuses it with
  `compaction-custody-changed: writer`.
- Ordinary evidence keeps schema 1. Its `head` is the base head: it must equal the restore head
  at preparation and be an ancestor of the live head at activation.
- The closed-history recipe in `store compaction-plan --closed-history` output and evidence files
  moves to schema 3. It replaces `checkpointDigest` and `head` with `baseHead`. A schema 2 recipe
  refuses with `closed-history-evidence-mismatch`.
- `store compaction-prepare` no longer accepts `--id`, and the closed-history form no longer
  needs a reservation. `store compaction-activate` output adds `checkpoint: {digest, head}` for
  the selected checkpoint.
- Activation no longer refuses with `compaction-head-changed`. A later write that protects a
  selected original refuses with the new code `compaction-selection-changed`, and a live journal
  that no longer extends the restore refuses with `checkpoint-restore-mismatch`. A refusal leaves
  the store unchanged and releases the reservation. A retry adopts the reservation of an
  interrupted activation with the same receipt ID.

Writers refuse with `compaction-reserved` while activation runs; Delivery Kit runners already
defer on it. See the [compaction runbook](../reference/store.md#filesystem-compaction-runbook).

## Coordination Kit 9.3

The compaction planners protect fewer closed message bodies. Formats, refusal codes and command
output are unchanged, and existing stores replay unchanged.

- A closed-history candidate's links are classified by kind. `msg` and `reply` links carry
  protection like `message` links. `artifact`, `commit`, `event`, `event-kind`, `evidence`,
  `policy`, `release`, `review` and `unblock-recipient` links are inert. Every link is checked, so
  an inert link no longer hides an open `work` or `question` reference.
- An imported original that is already handled or superseded closes at its import sequence
  instead of reporting `close-sequence-unavailable`.
- The recipient's valid close after the latest delivery attempt resolves `delivery-unresolved`,
  including an accepted Codex wake without a consumed notice and a coalesced wake.

A one-time closed-history cohort still lists only originals with a `msg.closed` receipt. See
[compaction planning](../reference/store.md#compaction-planning) and
[one-time closed-history compaction](../reference/store.md#one-time-closed-history-compaction).

## Coordination Kit 9.2

`question answer` no longer needs a work ID. Without one from `--work`, the question or an earlier
answer, it records the exact answer with `work: null`, closes the question and attempts the
owner's guarded wake, so the `recipient-question-pending` guard clears. `question project --id Q
--work W` later supplies the work item and writes the decision. Only `--supersedes` without a work
ID remains a usage error. See [questions](../reference/store.md#questions).

The journal gains one additive format: `question.answer-recorded` may carry `work: null`, and the
new `question.answer-work` event links such an answer to its work item. Existing events replay
unchanged, and older readers never see these forms unless a 9.2 writer records them. Upgrade
every reader of a shared store before using an answer without work. JSON output is additive:
`question.answer.work` can be null, and `question answer` can report `decision: null`.

A refused `question answer` on a pending question prints a second stderr line,
`Hint: question Q stays pending, ...`, after the existing refusal line. The exit codes and refusal
codes are unchanged.

The scheduled brief adds the `wake-question-guarded` exception and `counts.wakes.questionGuarded`,
and `counts.wakes.guarded` now includes those roles. No field is removed or renamed, and the
`review deliver` result is unchanged. See the [stored brief](../reference/review.md#stored-brief).

## Coordination Kit 9.1

A [Codex worker](../reference/store.md#codex-workers) is verified when it runs `work start
--parent`, `work evidence --stage implemented` or `work ready`: the CLI reads the caller's own
thread from the Codex control socket. Scheduled review lineage no longer admits a caller. The
child's process needs the same control socket the role's own wakes use.

Manual compaction prepare releases the writer reservation once its receipt is durable, so
ordinary writes continue while activation approval is pending. Activation takes the receipt's
acquisition again and refuses with `compaction-head-changed` after any write since preparation,
or with `compaction-custody-changed` when the file authority, selected checkpoint or writer
reservation changed. Receipt and reservation formats are unchanged.
A receipt prepared by 9.0 that still holds its reservation keeps working: activation adopts the
reservation, and cancel releases it. After a cancel, that receipt activates only while the
journal head is unchanged. See the [compaction runbook](../reference/store.md#filesystem-compaction-runbook).

## Coordination Kit 9.0

New standalone and shared installs use `coordination-kit.json` and ignored
`.coordination-kit/`. Existing standalone installs already use these paths. Shared
installs with `config.json` continue to open their existing `var/` state until the operator
moves it. Both the `apps` and `games` workspace schemas still work.

### App selectors

Update Coordination Kit callers to use `--app ID` and `app:ID` for new holds.
Review and ingest responses identify the app as `appId`. Use a Delivery Kit runner that
supports that command and response before changing the installed Coordination Kit pin.
Existing journal records, workspace configurations and runner event files keep their
original formats. Existing holds remain active until released through the ordinary commands.

### Migrate an existing workspace

The owner of the live workspace performs the cutover from its primary Git checkout.
This is a path change for an existing file journal. For a workspace still on a legacy
database, qualify file authority first using the [8.0 upgrade procedure](#coordination-kit-80).

1. Inventory the active configuration, registry, journal, authority receipt, route,
   state-root pointer and every consumer. Include role sessions, channel servers, tooling,
   resident delivery runners and scheduled reviews. Qualify the exact new CLI and library
   pins against a restore. Stage the newer reader on the legacy layout and adopt compatible
   Delivery Kit runners before switching the shared CLI. Replace only authorized idle, drained
   runners and verify each replacement still supports the installed reader.
2. At the existing idle boundary, drain runner gates, events, cursors and scheduled review
   transactions. Park all writers, including interactive sessions and any older automation
   with the old root or pin. Resolve any in-progress store transaction or compaction reservation
   through its owning procedure. Preserve every independent hold, question and approval.
3. Record the exact selected journal sequence and hash and registry revision using
   `store compaction-plan`. Take an independent backup outside the workspace, including the
   active journal and its checkpoints, tails, companion records, keys, authority receipt and
   source fence. Capture the registry, route, pointer and active transport and runner state.
   Restore and verify the backup independently against the same journal head and bindings.
4. Keep writers parked. Review the root `coordination-kit.json` and an ignore rule for
   `/.coordination-kit/`. Preserve the config's `apps` or `games` mode and its existing role
   references. Set `appStateRoot: "var"` to retain the old per-app bus paths, and keep `var/`
   ignored while it contains local records. Remove the old shared `config.json` from the active
   checkout and preserve it with the backup before moving the journal, so an older entry
   point cannot initialize a new store at the old path.
5. Move the selected journal directory and its authority receipt, registry, route and
   `work-protocol.json` pointer, where present, from `var/` into `.coordination-kit/`. Move
   the associated authority and registry lock files after verifying their owners are idle.
   Preserve the receipt, source fence and committed records byte for byte. Keep the configured
   external state root at its current absolute path. If there is no pointer, move the active
   wake and channel state to the new default location and retain access to referenced
   artifacts. Place current checkpoints and review state at the paths the new consumers
   resolve. Preserve old evidence references under `var/` where they are still used.
6. Select the reviewed canonical config and run read-only checks with the new pinned CLI
   before letting any writer resume. Match the same journal sequence and hash, registry
   revision, bindings, open holds, questions, approvals and pending work. Confirm there is
   one discoverable coordination store. If a readback differs, keep writers parked and
   reconcile the exact backup, paths and consumer pins.
7. Resume the verified owners and existing runners on the qualified configuration and pins.
   Check normal inbox, review and ingest paths, exact resident readbacks and the next genuine
   scheduled review. Keep existing controls and schedules, and retain the backup and
   readback evidence.

## Coordination Kit 8.0

8.0 uses the filesystem journal for standalone and shared coordination. A standalone checkout
uses `.coordination-kit/coordination/` and the primary coordinator checkout uses
`var/coordination/`. The first successful write initializes fresh state. Reads leave a fresh
checkout untouched.

For an existing file-backed workspace, keep the journal and its active authority receipt,
source-fence records, checkpoints, tails and independent backup. Keep the registry, channel
configuration, wake and artifact paths, runner controls and cursors in their existing places.
Confirm compatible installed CLI and library pins before switching readers and writers. Verify
the deployed reader on normal inbox, status, scheduled review and ingest operations where used.

A dormant legacy database or sidecar without active file authority blocks startup with
`file-authority-legacy-state`. Use the
[7.13.0 authority runbook](https://github.com/andornaut/coordination-kit/blob/v7.13.0/docs/upgrading.md#filesystem-authority-migration)
to qualify and activate existing history before adopting 8.0. Read or export legacy databases
with the verified 7.13.0 CLI and [historical store guide](https://github.com/andornaut/coordination-kit/blob/v7.13.0/docs/store.md).
For an explicitly approved fresh
reinstall, preserve the legacy state elsewhere before initializing the new checkout.

The optional [GitHub Issues task store](standalone.md#use-github-issues-for-active-tasks) is for
standalone GitHub projects that want shared task state. Existing standalone file tasks require
a migration before enabling it.

## Coordination Kit 7.13

New standalone work files place Verification immediately before Outcome and link dependencies
to their work files. The [standalone workflow](standalone.md#approve-and-build) explains how
to plan verification before building and record exact check results. Upgrade the CLI used for
`task ready` before preparing a candidate in the new format. The 7.13 CLI also accepts the
earlier work-file format.
Existing projects can [sync the managed lifecycle skill](../reference/commands.md#skills-sync) after upgrading.

## Coordination Kit 7.12

Use 7.12.1 or later for any real one-time closed-history operation. The 7.12.0 variant lacks
the required audited cohort boundary. An approved
[closed-history compaction](../reference/store.md#one-time-closed-history-compaction)
can reduce eligible closed message bodies in a filesystem checkpoint without collecting individual
replacement evidence. It requires the exact audited cohort file and the SHA256 of its raw
bytes through plan, prepare and activation. It also requires an independent restore, writer
custody, an exact reservation and separate activation approval. Check
[repeat compaction compatibility](#repeat-filesystem-compaction) before selecting a successor.
Retain the archive and restored history for verification and replay.

## Coordination Kit 7.11

The pinned package now synchronizes reusable skills at standalone project registration.
Existing standalone and shared workspaces can use the [managed skill sync](../reference/commands.md#skills-sync)
for the harness they actually use. Review any differing files by exact digest before adoption.
The managed set covers lifecycle, status, handoff and recovery. Cleanup remains individually installable.

## Coordination Kit 7.10

Install the bundled `agent-cleanup` skill with `skills install agent-cleanup` in a
project checkout. The skill covers attributable work and confirmed orphans and requires
a specific retention reason for Git bundles in the authorized cleanup scope. Existing
state and project pins can stay in use. See the [skill installer](../reference/commands.md#skills-install).

## Coordination Kit 7.9

The read-only `task find` and `work find` commands add description lookup to standalone
projects and shared workspaces. The release also bundles the optional `coordination-lifecycle`
and `coordination-status` skills. The [command reference](../reference/commands.md#skills-install) shows
how to install them. Existing clients can keep their pins and store state.

## Coordination Kit 7.8

7.8.0 reads both legacy `games` configurations and schema-1 `apps` workspaces. To adopt
app mode without moving existing bus, review or registry state, use the
[in-place migration](../reference/configuration.md#migrate-a-legacy-coordinator-in-place).

Qualify the exact coordinator CLI pin before adopting a runner that writes `appId` in
schema-1 events. The 7.8 CLI reads both event spellings. `--game` keeps the legacy
response field and `--app` echoes `appId`. Check the runner's CLI range separately from
its bundled library pin. Compare the installed `--version --json` digest with the
approved release and verify the next scheduled review using the workspace's existing controls.

In app mode, runners and privileged operators need
[explicit grants](../reference/store.md#app-mode-permissions). A recipient can still collect a message
from an unbound sender. An [unverified original](../reference/store.md#unverified-originals) needs
an exact user decision before the recipient records handling.

Direct `build/store` callers of `setPolicyHold` and `releasePolicyHold` pass
`PolicyHoldAuthority` (the current layout and registry) between the store and the actor.

## Coordination Kit 7.3

Update the exact release pin and lockfile in the primary coordinator checkout. Delivery Kit
8.4.0 accepts the 7.3 coordinator CLI through its `>=3.0.0 <8.0.0` runtime range. Keep its
separate bundled-library pin within `COORDINATION_KIT_RANGE`.

Verify the installed digest with `--version --json`, then check each resident runner's CLI
observation and the next scheduled review. The review result schema remains 1. The new wake
plan can resume an interrupted review on an exact same-slot retry. See the
[review seam](../reference/review.md#cli-seam) for retry limits.

`msg send` now accepts [unbound senders](../reference/messages.md). Global help and version forms use strict
option parsing. Unknown or repeated flags exit 2.

## Coordination Kit 7.2

7.2.0 removes `question reconcile`. Since 7.1.0 no command records a native question identity, so
it always reported `native-question-unlinked` unless an older store held a link. It now exits 2 as
an unknown command instead of printing that observation. No other command, option, output or exit
code changes, and existing stores and journals rebuild unchanged, with any recorded native
identity still on `question list` output and the pending-question wake blocker.

- `build/store` no longer exports `storeQuestionReconcile`, `requireOwnQuestion` or the
  `NativeQuestionProof` type.

## Coordination Kit 7.1

7.1.0 removes `question attach` and `question reask`. Neither ever completed: `attach` failed
with `store-read-only`, and `reask` with `native-question-unlinked` or
`native-question-unverified`. Either now exits 2 as an unknown command instead of 1. No other
command, option, output or exit code changes, and existing stores and journals rebuild unchanged.

- `build/store` no longer exports `linkNativeQuestion`, `reaskNativeQuestion`,
  `storeQuestionAttach` or `storeQuestionReask`. `NativeQuestionProof` no longer has the
  `closed-without-answer` status, which no observation produced.

## Coordination Kit 7.0

7.0.0 parses every command's options by one rule and takes the clock, environment and host name
as explicit parameters. Upgrade Delivery Kit first, then game-coordinator and its pin together.

1. Delivery Kit: widen `COORDINATOR_CLI_RANGE` in `src/compatibility.ts` to include 7.x, such as
   `>=3.0.0 <8.0.0`, update its expected string and the `7.0.0` row in
   `src/compatibility.test.ts`, and release it on the existing drained adoption path. The runner
   seam is unchanged: `review deliver`, `events ingest` and `--version --json` keep their
   arguments, schema 1 replies, reason tokens and exit codes. The bundled `build/registry`,
   `build/review` and `build/shared` modules come from Delivery Kit's own pinned dependency, inside
   `COORDINATION_KIT_RANGE`, and do not change. When Delivery Kit later moves that dependency to
   7.x, pass a clock as the first argument of `createRegistry` in `src/cli.test.ts` and
   `src/commands/control.test.ts`, such as `createRegistry(() => new Date(TIME), layout, ...)`.
2. game-coordinator, in the same change as the 7.0.0 pin: widen the kit version check in
   `scripts/role-tools.mjs` from `^[3-6]\.` to include 7. `resolveCodexControlSocket({ env })` in
   `scripts/sessions.mjs` is unchanged; the managed socket now comes from `env.HOME`.
3. No script, test or document in Delivery Kit, game-coordinator or the game repositories passes a
   repeated single-value option.
4. Breaking CLI changes ([options and refusals](../reference/commands.md#options-and-refusals)):
   - Every command refuses a single-value option given more than once with exit 2. The `work`
     store verbs, `graph`, `graph why`, `work check`, `status`, `claude channel`,
     `review deliver`, `review show` and `events ingest` took the last value. The store verbs and
     `harness select` already refused one. Options that `--help` shows with `...` still repeat.
   - The store and `work` verbs refuse a blank positional, such as `msg done " "`, as a usage
     error, exit 2.
   - A `work` store verb failure that is not a store refusal prints `work_operation_failed`
     instead of `store_operation_failed`.
   - `question attach` with verified native evidence prints `store-read-only` where 6.4.0 printed
     `store_operation_failed`. It still records nothing: the attach service opens the store
     read-only before linking, as in 6.4.0.
5. Breaking API changes. Each clock is a `Clock`, `() => Date`, exported from `build/shared`:
   - `build/registry`: `createRegistry(clock, layout, initial, options?)`,
     `updateRegistry(clock, layout, expectedRevision, mutate, options?)` and
     `selectHarness(clock, layout, expectedRevision, selection, options?)`. `UpdateOptions.now` is
     removed.
   - `build/store`: `Store.open(clock, path)`, `Store.openFileProjection(clock, path, files)`,
     `Store.forLayout({clock, env}, layout, options?)` and `Store.readLayout({env}, layout)`.
     `OpenOptions` is removed and `StoreContext` added; a `readLayout` store refuses to time an
     event with `store-read-only`. `StoreServiceContext` and `IngestContext` require `clock` in
     place of the optional `now`. `storeRetire` takes the archive date from `clock` and no longer
     accepts `date`. `publicText(hostname, value)` and
     `answerQuestion(hostname, store, actor, id, input)` take the host name to refuse;
     `storeQuestionAnswer` and `storeQuestionProject` take an `AnswerContext` with `hostname`.
   - `build/review`: `deliverReview(options, layout, game, slot, signal?)`, where `options`
     requires `clock` and `env`; `storeReview` and `surveyNative` contexts require `clock`;
     `showBrief({env}, layout, selection)` and
     `coordinationEmit({clock, env}, layout, game, project)`.
   - `build/shared`: `resolveCodexControlSocket(options)` requires `options.env` and takes the
     managed home from `options.home`, else `env.HOME`, not the operating system's home lookup.

## Coordination Kit 6.0

6.0.0 is a coordinated cutover. Upgrade Delivery Kit first, then game-coordinator and its pin
together.

1. Delivery Kit: widen `COORDINATOR_CLI_RANGE` in `src/bus/pin.ts` to include 6.x, such as
   `>=3.0.0 <7.0.0`, and release it on the existing drained adoption path. The runner seam is
   unchanged: `review deliver`, `events ingest` and `--version --json` keep their arguments,
   schema 1 replies, reason tokens and exit codes.
2. game-coordinator, in the same change as the 6.0.0 pin:
   - Widen the kit version check in `scripts/role-tools.mjs` from `^[345]\.` to include 6.
   - Delete `scripts/inbox-reminders.mjs`, `tests/inbox-reminders.test.mjs` and the guarded
     reminder and coordinator attention text in its README, `docs/game-policies.md`,
     `roles.json` and the generated `docs/roles.md`. The scheduled review now wakes every
     recipient with unread originals once per slot.
   - Run `npm ci` at the root, then reconnect each running Claude role's channel with `/mcp`.
     The channel configuration is unchanged; the reconnect loads code that reads the new wake
     and channel status file locations. A session already rotated by `/clear` reconnects with
     its old launch `--conversation`; the channel follows the `/clear` lineage to the role's
     current binding ([Claude channel](../reference/review.md#claude-channel)), so no relaunch is needed.
3. Breaking changes:
   - The `reminder list`, `reminder claim`, `reminder check`, `reminder settle`,
     `decision marker` and `decision resolve` verbs are removed. No wake reads a decision
     marker; the review still reports an existing marker's structure read-only.
   - `msg send` no longer creates coordinator attention notices and its output has no
     `attention` field.
   - Claude wake files move from `wake/<conversation>.json` to `wake/roles/<role>.json`, and
     channel status files from `channel/<conversation>.json` to `channel/roles/<role>.json`
     (schema 2, with `role`), both under the state root.
   - `cancelQuestion(store, actor, id, reason)` in `build/store` takes no fourth argument.
4. Old `wake/<uuid>.json` and `channel/<uuid>.json` files are no longer read and are safe to
   remove once every channel is reconnected. Those older stores remained readable under 6.0.

## Coordination Kit 4.0

1. Verify that the existing Delivery Kit runners accept Coordination Kit 4.x. Upgrade the
   runners on the existing drained adoption path before changing the coordinator pin. Runner
   review and ingest still use schema 1 replies.
2. Upgrade the coordinator's inbox reminder executor and Coordination Kit pin together.
   `reminder list` returns schema 2, with ordered ID arrays in `candidates[].originals` and
   `candidates[].deferredOriginals`. Claim the offered prefix and submit the exact claim
   `notice` after the existing native and frontend checks.
3. Run `graph` and `graph why` directly. Both return schema 2 and read current Git and store
   records each time. Remove calls to `graph index` and references to the old JSON `index` key.
   Old cache files and SQLite cache tables can remain on disk during the cutover.

Filesystem compaction is a separate coordinator operation with its own restore, approval and
idle boundary. Follow the [compaction runbook](../reference/store.md#filesystem-compaction-runbook) before activation.

## Repeat filesystem compaction

A runtime that supports repeat compaction opens a first-generation store from Coordination Kit
4.1.x directly. Before selecting a second checkpoint, qualify and upgrade every reader and
writer that shares the store, including running Delivery Kit consumers and the coordinator CLI.
Coordination Kit 4.1.x checks the selected receipt against the original journal's first fence.
After a successor is selected it refuses access with `checkpoint-fence-mismatch`. Existing open
old-generation writers also refuse because their own journal is permanently fenced. Keep the
prior checkpoint, tails and independent restore. Re-selecting a predecessor cannot roll back
the store. Follow the [compaction runbook](../reference/store.md#filesystem-compaction-runbook) for custody,
approval and recovery.

## Filesystem authority migration

For historical migration or exports from the retired database authority, use the
[7.13.0 runbook](https://github.com/andornaut/coordination-kit/blob/v7.13.0/docs/upgrading.md#filesystem-authority-migration)
with that verified CLI. See the [8.0 upgrade steps](#coordination-kit-80) for current adoption.

## From 3.0.0

- A handoff hold no longer withholds wakes once `harness select` binds the role on the handoff's
  target harness, so the target session can be woken to run `handoff active`.

## From 2.1

3.0 removes the Phase 4 layers of the [simplification plan](../design/simplification.md#phase-4-thin-protocol-and-retirement).
Identity and fencing come from the registry binding alone.

Removed:

- Commands: every `protocol` command, every `ledger` command, `message send|dispatch|status|reconcile|retire-spool`,
  `inbox snapshot|ack`, `events flush`, `store cutover`, `store import --from-legacy`, `--capture`,
  `claude channel --state-dir` and `question open --options-file` (now repeated `--option LABEL`).
- Mechanisms: epochs, claims, enrollment, adoption, coverage, intake offers, the request ledger,
  protocol journals, the legacy message store, the Claude spool, the transport outbox, the bus
  `events/` outbox, review snapshots, acknowledgements and reconciliation, the legacy native
  review path, Codex worker verification and the Codex worker inbox. `claude channel` only
  emits wakes.
- Package subpaths: `build/protocol`, `build/accounting`, `build/transport` and `build/events`.
  `build/review` drops `deliverScheduledReview`, `reviewOutcome` and `DEFERRED_PREFIX` and adds
  `deliverReview`; `build/store` drops the legacy import, `storeMode`, `isStoreMode` and
  `storeCutover` and adds the request and retirement functions. `build/registry` and
  `build/shared` are unchanged.
- Output: `status` is schema 2 without `coordinator.protocol`, `coordinator.ledger` and
  item `protocol` ([status](../reference/commands.md#status)); `work report` has no `publications` and no
  `unconfigured` state; `claude ready` and `codex ready` print no `accounting`; `harness doctor`
  reports `channel_reference` as the wake file (`source: "wake_file"`).

Added:

- Commands: `session start` and `handoff open|ready|state|active|show`,
  with the `sessions`,
  `handoffs` and `handoff_roles` projections, added when a 2.1 store is first opened; see
  [sessions and handoffs](../reference/store.md#sessions-and-handoffs). The schema version stays 1.

`var/work-protocol.json` becomes `{"schema":2,"stateRoot":"/abs"}`. 3.0 still reads the 2.1
shape and ignores `work-protocol-fence.json` and `<stateRoot>/workspace.json`.

### Retirement runbook

Run it once at the 3.0 cutover, in a window after a scheduled review with no planned handoff.

1. Pin 3.0 at the coordinator root (`npm ci`) and replace each runner with delivery-kit 7.0 while
   idle. No 2.1 writer remains, so the ledger and protocol journals are frozen.
2. Back up the state root and `var/work-protocol-fence.json`.
3. Run `store retire --dry-run` and match `requests` and `paths` against the inventory.
   `requests.unowned` lists requests no binding can close; give them an owner or close them
   after import as `game-coordinator` through a work item.
4. Run `store retire --apply` as `game-coordinator` and keep its `archive.sha256`.
5. Rewrite `var/work-protocol.json` to `{"schema":2,"stateRoot":...}` with the same state root.
6. Each owner maps its imported requests to work files, or closes them with `request close`.

The originals stay in place; deleting them needs separate user approval.

### Rollback

1. Restore the archive over the state root (`tar -xzf phase4-<date>.tar.gz -C <stateRoot>`, and
   `var/work-protocol-fence.json` from its `var/` member) and the 2.1 `work-protocol.json`.
2. Pin coordination-kit 2.1.2 at the coordinator root and delivery-kit 6.1 in each game, `npm ci`,
   and replace the runners while idle.
3. The frozen state restores exactly. Store events recorded since, including the imported
   requests and `store.retired`, remain in `coordination.db` as history; 2.1 ignores them.

To read the archive without rolling back, extract it to scratch and run the 2.1.2 CLI that the
manifest's `readWith` names against that copy.

## From 2.1.1

- `gate_passed` (delivery-kit 6.1.2 and later) is a quiet type: stored as an event, not delivered,
  and it proves the gate for COMPLETE.

## From 2.1.0

- `work check` no longer requires `approved` on a `proposed` or `declined` item, and accepts
  `supersedes` as one ID or a list, checking every target.
- `status` reports `workFile.supersedes` as a list of IDs (empty when there is none) instead of
  one ID or null; each named item is `superseded` by this one.

## From 2.0

2.1 adds [work records](../reference/store.md#work-records), the [decision graph](../reference/store.md#decision-graph), the
[approval-ledger import](../reference/store.md#approval-ledger-import) and
[questions, holds and decisions](../reference/store.md#questions-holds-and-decisions). The store file, its
schema version and every 2.0 event are unchanged; message and runner behaviour is unchanged apart
from the wake guard below.

- Work verbs: `work start`, `work evidence`, `work block`, `work unblock`, `work ready`,
  `work finish`, `work show`, `work history`, `graph`, `graph why`, `graph index`, and
  `store import --approval-ledger FILE`.
- Store: the `work`, `work_evidence`, `work_retained`, `questions`, `decisions` and `holds`
  projections are added when a 2.0 store is first opened by 2.1, filled from existing events; the schema version stays 1. `graph index`
  adds derived tables that are safe to delete.
- Work files: `owner` is a new optional front-matter field and Decisions sections may carry
  decision lines. A 2.0 `work check` reports `owner` as `field-unknown`: release 2.1, bump every
  repository's pin, then add the field.
- `status`: adds `coordinator.store`, and `store` and `deliverySource` per item. Store stage
  evidence is preferred to Git for `landed` and `deployed`, an open store block sets `blocked`, and
  an unavailable store exits 1. Existing fields keep their meaning.
- Approval ledger: freeze `approval-ledger.json`, run `store import --approval-ledger FILE
--dry-run` and check that the outcome counts sum to the entry count, then import as
  game-coordinator. Owners stub the listed entries without a work file. Imported holds are never
  released by import.
- Question verbs: `question open|answer|cancel|list`, `hold set|release|list` and `decision list`.
  Writes go through the registry fence, and only the owning role answers, cancels or releases its
  own records.
- Holds: `work start` refuses an item that an active hold covers (its `work:` scope, its owner's
  `role` hold or its `game:` hold), including imported approval-ledger holds, which keep their
  recorded owner.
- Decisions: `question answer` records a typed decision and appends its `- D<n> (...)` line to
  `docs/work/<id>.md` in the main checkout of the caller's repository, left unstaged. Commit it
  with the role's next commit.
- Wakes: a recipient with a pending question or an active `role` hold gets no wake, logged
  `guarded`. Each owner records its existing pending prompts with `question open` so the guard
  sees them; the native prompt is not touched. The Codex native question check still runs.
- History: `msg history` without `--include-body` is unchanged. `--include-body` identifies the
  caller and shows bodies only to the message's sender, its recipient and `game-coordinator`.
- Library: `@andornaut/coordination-kit/build/store` adds the question, hold and decision functions,
  `QUESTIONS_PROJECTION` and `questionHoldGuard`, which is now the default `storeGuard` of
  `wakeRecipient`. Pass `NO_STORE_GUARD` to keep the 2.0 behaviour.
- Rollback: a 2.0 CLI ignores the new event kinds and tables; they stay in the store as history.

## From 1.3

2.0 adds the [coordination store](../reference/store.md), `coordination.db` beside the wake files, its verbs,
runner event ingest, the stored review brief and the cutover. Until `store cutover --apply`, every
1.3 path behaves as before: the legacy message store, the `message` commands, native review
briefs, `events flush` and the event outbox.

- New verbs: `msg send`, `inbox`, `msg done`, `msg retain`, `msg status`, `msg history`,
  `store import`, `store export`, `store rebuild`, `store cutover`, `events ingest` and
  `review show`. `inbox` alone is the store read; `inbox snapshot` and `inbox ack` are unchanged.
- Identity: writing verbs take no `--from`. The caller is the role whose effective registry
  binding equals `--native-id`, `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`; no enrollment or
  epoch is involved. Workers write under their parent with an unverified `--worker NAME`.
- Delivery: `msg send` stores the message, then sends at most one wake per recipient: the Claude
  wake file that `claude channel` already watches, or one guarded Codex queue add. Wakes carry no
  payload; recipients run `coordination-kit inbox`. There is no `dispatch` or `reconcile`.
- Closing: `msg done ID` or `msg retain ID --reason R --next-boundary B` replaces the receipt,
  artifact and `message reconcile` sequence.
- Runner seam: delivery-kit 6.1 runners append to `var/games/<g>/bus/events.jsonl` and call
  `events ingest`, which stores runner events and COMPLETE as messages from `delivery-kit`
  ([runner events](../reference/store.md#runner-events)). 6.0 runners keep `events flush`. Install 2.0 at the
  coordinator root before any 6.1 runner starts; 6.1 requires `>=2.0.0 <3.0.0`.
- Store mode: the [2.0 store cutover fence](https://github.com/andornaut/coordination-kit/blob/v2.0.0/docs/store.md#store-mode) selects it. Then `review deliver`
  stores a one-page brief per (game, slot) ([stored brief](../reference/review.md#stored-brief)), review
  health goes to the store, and legacy message writes are refused with `store-cutover`.
- Doctor: Claude rows report `channel_command` (the configured channel command against the stable
  path) and `channel_server` (the version and digest the running channel wrote at start).
- Channel: `claude channel` writes a [status file](../reference/review.md#channel-status-file) at start. Move
  every channel MCP config to the stable command
  `node <root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root> claude channel`
  before the cutover; an `npx` command needs one relaunch onto it.
- Library: `@andornaut/coordination-kit/build/store` is a new subpath, and `build/review` adds the
  stored brief; the others are unchanged.
- Cutover: follow the [2.0 runbook](https://github.com/andornaut/coordination-kit/blob/v2.0.0/docs/store.md#runbook), in one window from :35 to :55 after a review.
- Rollback: [2.0 store rollback](https://github.com/andornaut/coordination-kit/blob/v2.0.0/docs/store.md#rollback). Restoring the previous fence returns this kit to
  legacy mode, and restoring the 1.3 pins makes a 1.3 CLI work again; `coordination.db` stays.

## From 1.1

On-disk formats are unchanged; 1.2 adds files beside them. Runners that bundle 1.1 and the 1.2 CLI
work against the same state.

- Capture: automatic accounting capture at inbox snapshots, scheduled reviews, `message send`,
  `protocol boundary` and the mutating `protocol work-*` and `message-*` commands is off. Pass
  `--capture` to restore it for a call; `ledger boundary` still captures. The ledger and intake
  then grow only from explicit commands, coverage reports list fewer references, and enrollment
  and adoption are not refused for it. The library seam `deliverScheduledReview` takes
  `options.capture`; without it a bundled runner's reviews do not capture either.
- Runner seam: `review deliver --game G --slot S` and `events flush --game G` print one typed JSON
  line each ([review](../reference/review.md#cli-seam)). They replace parsing `DEFERRED_PREFIX` and
  `flushEvents` calls in the runner. Recorded results are new files under
  `games/<g>/bus/unblock/review-deliver/`. `flushEvents` now returns its result.
- Identity: `--version --json` prints the version and the sha256 of `dist/cli.js`; every seam result
  carries the same pair. Plain `--version` is unchanged.
- Channel: `claude channel` drains the legacy spools as before and also watches the conversation's
  [wake file](../reference/review.md#wake-files); no wake file is written yet. A channel configuration that runs
  `node <gc>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <gc> claude channel` keeps
  the same command across releases, so after this one-time change `npm ci` plus `/mcp` reconnect
  adopts each later release without a relaunch. A session started with another command needs one
  relaunch onto that path.

## From delivery-kit 4.7

The coordination commands, modules and state move out of delivery-kit unchanged. delivery-kit
keeps the game operations (`run`, `runner unit`, `status`, `control`, `check-config` and
`request`) and, from 5.0, depends on this package.

- State: nothing moves and nothing is rewritten. The state root, registry, route, message store,
  Claude spool, receipts, ledger events, protocol journals and artifact store keep the byte
  formats delivery-kit 4.7.0 wrote, and both kits read and write them.
- Commands: `delivery-kit GROUP VERB ...` becomes `coordination-kit GROUP VERB ...` for the
  `inbox`, `message`, `ledger`, `harness`, `claude`, `codex` and `protocol` groups, with the same
  options, JSON output and exit codes. Errors on stderr are prefixed `coordination-kit:`.
- Root: `--root` and `DELIVERY_KIT_ROOT` keep working. `COORDINATION_KIT_ROOT`, when nonempty, takes
  precedence over `DELIVERY_KIT_ROOT`.
- Channel MCP configuration: run `coordination-kit ... claude channel` instead of
  `delivery-kit ... claude channel`. The server still identifies itself as
  `delivery-kit-channel`, so an existing server key needs no change. Relaunch each session after
  the change; `/mcp` reconnect reruns the command the session launched with.
- Library imports: `@andornaut/delivery-kit/build/registry`, `/build/transport`,
  `/build/accounting` and `/build/protocol`, and their unprefixed aliases, become
  `@andornaut/coordination-kit/build/registry`, `/build/transport`, `/build/accounting` and
  `/build/protocol` with the same symbols. This package has no unprefixed aliases.
- Output: `harness doctor` keeps `recovery_owner: "delivery-kit"` for adapter failures the kit
  must recover, as delivery-kit 4.7.0 printed it.
- delivery-kit's removed command forms from 2.0 and 3.0 (`monitor ...`, `channel ...` and the
  others) are not recognized here; they print usage and exit 2.
