# Upgrading

## Upgrade to Coordination Kit 20

Finish pending role mappings and cutovers, whose audits record a projection digest, before
upgrading. Install the new CLI for every caller together, then update scripts, skills and
policies that name the removed flags.

### Close or transfer messages

- `msg retain` is removed, with `--until`, `--next-review` and `--next-boundary`. A message is
  open from `msg send` until its recipient runs `msg done` (handled or superseded) or
  `msg transfer`. Track a wait in the work item, question or hold it depends on.
- Historical `msg.retained` events and retained imports replay as open `delivered` messages.
  Their owner, reason and boundary no longer appear in message output. Reviews stop routing
  overdue retentions; earlier briefs still render their `retention-overdue` exceptions.
- `work retain` is unchanged.

### Read messages

- `msg inbox` records collection and prints every open message for the role with its full body.
  Its output depends only on the open set. `--include-body` and `--peek` are usage errors, and
  the output has no `delivered` count. `--all` also lists closed messages.
- `msg peek` replaces `msg inbox --peek`. It prints the same listing as `msg inbox` and records
  nothing, so it works while a role is held or during a cutover. `msg peek ID` prints one
  message with its body for any caller.
- `msg status ID` prints delivery and wake diagnostics without the body and takes no caller
  options. `msg history` prints metadata only. Both refuse `--include-body`.
- Message reads have no access control. Restrict filesystem access to the store instead.

### Update wake notices

New wakes say `coordination-kit msg inbox --role ROLE`, recorded as text format `action-v2`.
Codex claims from earlier releases keep `action-v1`, which still replays with
`--include-body`. Upgrade every Codex queue reader before mixing versions.

### Recover failed wakes

Coordination Kit 20 clears the outstanding wake after a `failed` wake, as it already did after
a `guarded` one, so the next stored original attempts one new wake. Stores replay earlier
failed wakes the same way.

A role with three guarded or failed wakes since its last inbox read is reported once to the
[review route](../reference/review.md#review-route) recipient. Keep `route.json` with the
coordinator as its recipient to receive these reports. The reserved `coordination-store` sender
sends them and shows as verified; update filters that matched `delivery-kit` for these reports.
See [wake failure reports](../reference/store.md#wake-failure-reports).

## Update command selectors

Update scripts when installing the new CLI. Stored tasks, holds and handoffs
keep their existing format.

- Use `--app ID`, `--kit ID`, `--role ROLE`, or `--workspace` with
  `status` and `work find`. Omit the selector to search all repositories.
- Select holds with `--app`, `--work`, or `--role`. Use `--owner` when you need
  explicit attribution for an app, work, or policy hold.
- With `handoff open`, repeat `--role` to select roles or pass `--role all`
  to select the whole workspace.
- Replace `question close-legacy` with `question cancel`, keeping the same question ID,
  `--reason` and `--approval` reference. Existing cancellation records replay unchanged.
  Ordinary cancellation still takes only the ID and `--reason`.
- Use `harness ready --harness claude` or `harness ready --harness codex` for a forced
  readiness probe. Omit `--harness` to probe each role's effective harness.
- Read JSON from `graph` directly. Remove `--format` from graph invocations.
- Pass the requested change as `--description TEXT` to `task propose`.
  Skill installation and sync already target the project by default.

## Move routing roles into events

Delivery Kit 14 keeps only `scheduledTicks` in the `reports` section of `delivery-kit.json`.
Before adopting it, move each app's routing roles into an
[event source](../reference/configuration.md#event-source) in `coordination-kit.json`.

1. For each app, add `events` to `apps.<id>`, or at the top level of a standalone project.
   Copy `reports.recipient` to `recipient` and `reports.workerParents` to `workerParents`.
2. Set `path` to the runner's current bus directory relative to the checkout root, such as
   `var/apps/<id>/bus` with `appStateRoot: "var"` or `.coordination-kit/apps/<id>/bus` by
   default. Keeping the existing directory preserves the event logs and ingest cursor.
3. Confirm that the next `events ingest --app ID` reports the expected counts and that its
   notices reach the recipient. Then adopt Delivery Kit 14, which drops `recipient`,
   `workerParents` and `project` from `reports`.

Apps without `events` keep reading `delivery-kit.json` `reports` unchanged.

## Upgrade standing compaction

1. Resolve pending runs with the old CLI and configuration before switching.
   Finish activation or cancel the exact reservation before fencing and
   retire the unused receipt. Cancellation releases a reservation only.
   After fencing, finish the exact activation retry with the old CLI.
2. The upgrade leaves live configuration untouched. At the planned cutover,
   replace named entries with [one workspace-wide rule](../reference/configuration.md#closed-message-retention).
   Use `keepRecent` for the former count window and retain `minAgeDays`.
   Drop names, recipient selectors and approval references. A rule limited
   to one role or app cannot be carried over without widening its scope.
   Omit `compaction` unless the terms apply to every recipient.
3. Remove policy selection arguments from scripts. With the rule configured,
   run `store compaction plan` for a preview and add `--restore DIR` to
   qualify. Generate fresh schema 3 evidence and a new receipt. Configured
   activation takes no approval argument and returns no approval field.
   Keep the separate approval steps for ordinary and explicit cohort runs.

Prior journal policy events remain readable as history. See the
[standing compaction runbook](../reference/store.md#standing-closed-history-policy).

## Migrate review settings

Move candidate review into the top-level `review` array in `coordination-kit.json`.
For an external install, edit the configuration in the external directory.

1. If you used `coordination-kit-review.json`, move its fields into the first
   stage and add `"type": "ai"`. Rename `rounds` to `maxRounds` and keep the reviewers. Copy the old
   `required` value to `runByDefault` or set it to `true` if omitted. Set
   `blockOnFail` to `false` if the old `onExhausted` was `advisory`, or `true`
   otherwise. Keep per-item overrides.
2. Replace the old standalone `"review": "pr"` with a `{"type": "pr"}` stage
   after AI, or as the only stage if there was no AI configuration. Keep the
   forge integration. Shared workspaces handle forge review externally.
3. The old `off` and `chat` modes add no stage. Keep any AI stage from step 1.
   If no stages remain, omit `review` or use `[]`. Chat approval is removed.
   For required human review, configure PR review and enforce it in the forge.
4. Retire the separate review file once its settings are transferred. Update
   automation to configure review in JSON instead of passing `--review` to
   `init`. Remove calls to `task approve-review`. Keep any separate build
   approval and verify the integrated revision with `task verify`.

See the [AI stage example](ai-review.md#configure-a-review) and
[standalone merge workflow](standalone.md#review-and-merge). Upgrade all
work-sync clients before sharing tasks with AI overrides.

### Refresh installed copies

The release owner packages the updated CLI, guides and skills in a
[new major release](development.md#compatibility-and-releases). Maintainers
of downstream bundles that embed these files republish them with the new
dependency. Keep previously published archives and tags intact.

Update the package or [archive pin](getting-started.md#install-pinned-archives-in-a-checkout)
and migrate each configuration together. Installing the package alone
leaves the old settings in place.

- **Standalone projects** commit the updated configuration to the configured
  base branch. Refresh the local remote-tracking ref used by task review.
- **Shared workspaces** update each owning repository's `coordination-kit.json`
  on local `main`. Preserve existing workspace fields. A repository that only
  had a separate reviewer file can use the [AI example](ai-review.md#configure-a-review)
  with its own reviewers. Keep forge policy with the existing owner.
- **External installs** update the private pin, configuration and relative
  skill files in the external directory. Leave the source checkout unchanged.

For managed project copies, check the installer's skill refresh result or
[run skills sync](getting-started.md#sync-project-skills) for each harness
to update lifecycle and status. Review local edits before replacing files.
Refresh the packaged `skills/coordination-work-review/SKILL.md` separately
wherever it was copied. For a global reference, update the
[shared reviewer skill](ai-review.md#configure-a-review) on each review
machine. For a tracked skill, commit the updated copy on the base branch.
A changed reviewer skill requires a fresh result when the gate applies.

## Adopt the Git work journal

Use [offline migration](standalone.md#import-a-legacy-control-issue-offline) before
retiring an Issues-backed installation. Existing local task and work records remain in
the file journal. Run `ck work migrate` in each participating repository. The schema 1
branch contains a JSON file per ID and is independent of the source branch. An imported
candidate preserves its original revision in the ready payload. Upgrade all journal
writers and readers together before synchronizing. Delivery Kit runner and event APIs
are unchanged. Migration, sync and compaction never launch or replace a runner.

## Convert a shared workspace to Coordination Kit 18

Upgrade Coordination Kit, Delivery Kit and Workspace Kit as a qualified set.
For an existing workspace with a schema 4 checkpoint, stage its canonical
app and role data before starting the new runtime.

1. Park affected writers and drain the existing delivery runners. Keep the
   source checkpoint, registry, review receipts and runner logs available as
   read-only inputs. Record the source head, registry revision and package pins.
2. Check out the exact source of Coordination Kit 17.0.2 separately. Use that
   source to read the predecessor layout and journal. Take a separate copy of
   the selected review receipt directory. Supply the full repository inventory
   from the predecessor checkout, including its verified repository name
   continuity, in `portable-scope.json`.
3. Run the staging command from the checked Coordination Kit 18 source. Use a
   fresh destination outside source checkouts on the same filesystem as the
   existing journal. The new checkpoint directory's identity must survive its
   move when the workspace has a checkout rebind.

```sh
node scripts/stage-canonical.ts \
  --old-source "$predecessor_source" \
  --workspace "$workspace" \
  --review-state "$review_snapshot" \
  --portable-scope "$portable_scope" \
  --destination "$staged_root"
```

The command writes `stage-manifest.json` only after checkpoint replay, protected
record comparison and portable work equivalence succeed. The manifest identifies
the staged configuration, registry, route, authority, witness and bus plans.
The stage can contain private coordination data. Keep it in the workspace
owner's private offline state.

At the owner-managed cutover, verify that the source head and all staged inputs
still match. Preserve the original authority as detached evidence. Install the
new checkpoint with its corresponding authority, source witness and checkout
continuity records. Install the canonical review receipts and app bus trees.
Bind each translated event cursor to its destination log file identity before
the runner starts. Verify the canonical role bindings, existing holds and
questions, reporter position, repeated review and work projection. Resume the
owners only after these checks pass. First Git publication follows the exact
canonical projection readback.

## Retire selected successor admission

1. Inventory launchers, library imports, admission pins and selected journals.
   Retain the exact previously qualified 13.x archive, digest and compatible
   consumer builds for each deployment. A different build can fail the pin.
2. For selected state, preserve the source, selector, checkpoint, tail,
   external receipts and custody evidence. Verify replay and any required
   exports on an independent restore with the pinned reader. Keep that reader
   until migration has been independently qualified. Historical
   `registry.harness-selected` events require the exact successor deployment
   digest. The held cutover verifier lacks that pin and refuses replay with
   `cutover-registry-admission`. Use the original qualified successor reader
   for that history. Ordinary clients cannot open a fenced successor.
   Leave the fence and historical events intact.
3. Upgrade ordinary offline consumers together, including Workspace Kit and
   Delivery Kit. Verify launch, role resolution, inbox, pending work, questions,
   holds, delivery cursors and scheduled review after restart. Keep a selected
   deployment on its qualified pins while any dependency remains.

`recoverRoleIdentity`, `runRoleCutoverV1` and `runCheckoutRebindV1` remain
available. [Owner-controlled recovery](../reference/registry.md#control-a-role-cutover)
requires its original evidence. Held admission verification cannot reopen
a deployment. Journal event formats and ordinary store exports are unchanged.

## Migrate explicit message decisions

Move explicit message decisions to the
[linked question workflow](../reference/messages.md#record-an-explicit-user-decision).
Keep existing decision receipts and pending prompts. If a prompt is still open,
preserve the original and its displayed choices when recording the linked
question. Record only an actual user reply.

## Prepare scripts for the command migration

Check shell commands, argument arrays, generated briefs and scheduled jobs
against the [current command reference](../reference/commands.md#ids-and-store-paths).
Preserve roots, named options and retry IDs.

## Upgrade a shared workspace

Use a planned maintenance window. Rehearse with a restore before stopping the
live workspace.

1. Inventory writers, scheduled jobs and delivery residents. Qualify the exact
   Coordination Kit, Delivery Kit and Workspace Kit pins together. Check
   bundled libraries and configured command paths.
2. Drain affected runners and stop the affected writers and schedulers. Verify
   both resident locks are free before replacing a runner. Record the journal
   head, registry revision, pending work and messages, questions, holds, desired
   controls and delivery cursors. Take and verify an independent recovery copy.
3. Install the qualified pins and apply any migration while writers remain
   stopped. Check the installed artifacts and compare the recorded state by
   reading it with the new CLI. Keep writers stopped if the readback differs.
4. Resume the existing owners, runners and schedules with their recorded
   controls and cursors. Check status, inbox, event ingest and the next genuine
   scheduled review.

For new review and ingest callers, use `--app ID` and read `appId` in results.
Before selecting a new checkpoint, confirm every reader and writer supports its
format. Follow the [compaction runbook](../reference/store.md#filesystem-compaction-runbook)
for checkpoint selection.

## Migrate an existing workspace

The owner of the live workspace performs the cutover from its primary Git checkout.
This is a path change for an existing file journal. For a workspace still on a legacy
database, qualify file authority first using the [filesystem authority requirements](#filesystem-authority).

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
   `store compaction plan`. Take an independent backup
   outside the workspace, including the active journal and its checkpoints, tails, companion
   records, keys, authority receipt and source fence. Capture the registry, route,
   pointer and active transport and runner state.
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

## Filesystem authority

Keep the existing journal, authority receipt, source fence, checkpoints, tails and independent
backup during upgrades. If startup returns `file-authority-legacy-state`, the workspace needs
file authority before the current CLI can open it. Use the verified 7.13.0 CLI and its authority
migration procedure to qualify and activate the journal from a restore. Preserve the original
database and sidecars.

## Repeat filesystem compaction

Before selecting a successor checkpoint, qualify and upgrade every reader and writer that
shares the store, including resident Delivery Kit consumers and the coordinator CLI. Earlier
readers can refuse the successor with `checkpoint-fence-mismatch`. Keep the prior checkpoint,
tails and independent restore. A predecessor cannot be reselected as a rollback. Follow the
[compaction runbook](../reference/store.md#filesystem-compaction-runbook) for custody, approval
and recovery.

## Review receipts

Upgrade all callers that can deliver or retry a slot before the upgraded CLI writes its first
receipt. New results go under the Coordination Kit state root. Older CLIs read only the bus
location. Keep the old receipts in place and include both locations and the matching journal
in backups.

History reset and pruning bind the receipt bytes in both locations. A prepared reset remains
usable while its saved digest still matches. Prepare new evidence if receipts change.

Keep a compatible reader for stored schema 2 review receipt references. Set
`COORDINATION_KIT_REVIEW_RESULT_REFERENCES=0` in the existing runner environment to write new
full schema 1 results. Before rolling back to a schema 1 reader, restore affected receipts
from verified journal briefs while writers are drained and no history reset is prepared.
