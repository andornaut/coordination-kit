# Upgrading

## Retire selected successor admission

The next major release removes these package exports.

- `build/shared` removes `withRoleAdmissionV1`, `closeRoleAdmissionV1`,
  `roleAdmissionLockIdV1`, `RoleAdmissionV1` and `RoleClosureV1`.
- `build/store` removes `openRoleSuccessorV1`, `runRoleSuccessorV1`,
  `readRoleSuccessorRegistryV1`, `inspectRoleWorkerV1`, `serveRoleClaudeChannelV1`,
  `RoleSuccessorProviderV1`, `RoleSuccessorRequestV1`, `RoleSuccessorRegistryV1`,
  `RoleNativeProviderV1` and `RoleClaudeStreamV1`.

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
   for that history. Ordinary clients cannot
   open a fenced successor. Never clear a fence or rewrite historical events.
3. Upgrade ordinary offline consumers together, including Workspace Kit and
   Delivery Kit. Verify launch, role resolution, inbox, pending work, questions,
   holds, delivery cursors and scheduled review after restart. Keep a selected
   deployment on its qualified pins while any dependency remains.

`recoverRoleIdentity`, `runRoleCutoverV1` and `runCheckoutRebindV1` remain
available. [Owner-controlled recovery](../reference/registry.md#control-a-role-cutover)
requires its original evidence. Held admission verification cannot reopen
a deployment. Journal event formats and ordinary store exports are unchanged.

## Migrate explicit message decisions

The next major release removes `msg decide`. Change callers that displayed
a prompt or recorded an explicit user decision to use the
[linked question workflow](../reference/messages.md#record-an-explicit-user-decision).
Keep existing decision receipts and pending prompts. If a prompt is still open,
preserve the original and its displayed choices when recording the linked
question. Record only an actual user reply.

## Prepare scripts for the command migration

Migrate callers on 12.7 before changing the major version. Check shell commands, argument
arrays, generated briefs and scheduled jobs. Version 13 rejects the old forms below with exit 2.
See the [command reference](../reference/commands.md#ids-and-store-paths) for current syntax. Preserve roots, options and retry IDs.

| Retired syntax                  | Version 13 syntax                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `inbox`                         | `msg inbox`                                                                                 |
| `store compaction-VERB`         | `store compaction VERB` for plan, reserve, cancel, prepare and activate                     |
| `store compaction-policy-VERB`  | `store compaction policy VERB` for set, revoke and list                                     |
| `store compaction-archive-read` | `store compaction archive read`                                                             |
| `store history-prune`           | `store history prune`                                                                       |
| `store history-reset-VERB`      | `store history reset VERB` for plan, prepare, activate and retire                           |
| `--id ID` or `--id=ID`          | Put the ID immediately after the command, before any state, as in `handoff state h-1 sent`. |

This ID rule covers `msg send`, compaction reserve, cancel, activate, archive read and policy
set or revoke, question open, answer, project, cancel and close-legacy, hold set, release,
policy-set and policy-release, every handoff command and `request close`. Leave optional IDs
omitted where the caller previously used the default. Keep named options such as
`--native-id` and Delivery Kit's own `request --id`. A historical wake notice can still say
`coordination-kit inbox`. Collect it with `coordination-kit msg inbox` without changing the notice.

## Upgrade a shared workspace

Use a planned maintenance window. Rehearse with a restore before stopping the
live workspace.

1. Inventory writers, scheduled jobs and delivery residents. Qualify the exact
   Coordination Kit, Delivery Kit and App Coordinator pins together. Check
   bundled libraries as well as the configured command paths. Delivery Kit
   adapters that import the retired `isPermitted` API require replacement.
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
   `store compaction plan` (older CLIs use `store compaction-plan`). Take an independent backup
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
