# Commands

`coordination-kit --help` shows examples and a topic index. Use `coordination-kit help work`
to see preferred forms and `coordination-kit help work find` for exact syntax and root defaults.
The suffixes `-h` and `--help` work at both levels.
A bare noun that requires a verb prints its verbs to stderr and exits 2.

Use `msg inbox` to collect messages and record delivery.
Use `msg inbox --peek` to read unread metadata without recording delivery.

For `status`, `graph`, `docs audit` and `docs compact`, use `--json` as shorthand for
`--format json`. Supply only one selector. Status and graph default to JSON.
Both documentation commands default to Markdown.

## Usage

The `@andornaut/coordination-kit` package exposes the CLI as `dist/cli.js`. It uses Git and
`flock`, `claude agents --json` for Claude readiness, `gh` or `glab` for optional forge
workflows, and `tar` for store retirement.

Use `--repository-root DIR` for `init`, `project`, `skills`, `task`, `docs` and all `work` commands
except `work find`. The default is the working directory. Standalone project operations use the primary checkout.
All other commands, including `work find`, use `--coordinator-root DIR`, then `COORDINATION_KIT_ROOT`,
then `DELIVERY_KIT_ROOT`, then the working directory. Repository work commands also accept
`--coordinator-root` for live data, with the same environment precedence and no working directory fallback.

`--root` still selects the command's primary root. Give each root once, before `--`, as
`--flag DIR` or `--flag=DIR`. Duplicate and inapplicable roots are usage errors.

```sh
coordination-kit work report --repository-root /path/to/repo --coordinator-root /path/to/workspace
coordination-kit work find "Report latency" --coordinator-root /path/to/workspace
```

For `review deliver` and `events ingest`, omit `--app ID` only with one configured app.
Standalone `review deliver` defaults to the configured project ID. Standalone projects
have no event bus. If an inherited workspace root differs from the working directory,
supply `--app` or select the workspace explicitly with `--coordinator-root` or `--root`.
Keep explicit selectors in runner calls. An unscoped `review show`
still reads across scopes.
See [runner examples](store.md#runner-events).

Exit status is 0 on success, 1 for invalid configuration, a failed precondition, an unavailable
read or work-check findings, and 2 for a usage error or an unexpected failure. `review deliver`
and `events ingest` exit 0 for every typed result, 2 for a usage error and 1 for any other failure.
Errors go to stderr prefixed `coordination-kit:`. Commands with a JSON result keep it on stdout.

## Session defaults

In a standalone checkout, `project register` uses the sole declared role and the unique
native session from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`. With both present,
supply `--harness` or a matching `--native-id` to disambiguate. To register another
session, specify both flags. Multiple configured roles require `--role`.
Registration uses the Git checkout containing the caller's working directory, including
linked worktrees of the same repository. From outside the repository, or to select another
checkout, pass `--worktree PATH` relative to the primary checkout. Use `--worktree .` for the
primary checkout. The registration checks for conflicting bindings still apply.

Bare `harness doctor` diagnoses the sole configured role. For multiple roles, supply
`--role` or `--app`. Invalid scope exits 2. Unavailable workspace configuration exits 1
with `doctor_configuration_unavailable`. Harness selection always needs explicit scope and revision.

## App selector defaults

Use `--app ID` to target delivery events or scheduled briefs. Use `--role ROLE`
for a registered agent role.

When `--app` is omitted:

- `review deliver` uses the standalone project ID or the sole configured app.
- `events ingest` uses the sole configured app.
- `review show` looks across apps for the latest stored brief, or for a brief at
  the supplied slot.

For `review deliver` and `events ingest`, supply `--app` if no unique target
exists. If an inherited coordinator root differs from the working directory,
pass `--app` or select the coordinator root explicitly.

## Role rename preflight

Run `coordination-kit role rename FROM TO --dry-run` with the coordinator root.
This mode inventories references without changing the workspace. Runtime role addresses
are exact registry keys. Change a persisted role key through an offline migration of
the registry, configuration and durable references before restarting writers.

The schema 1 JSON report records the registry revision, verified journal head,
source and destination role references, app operations, handoff directory presence,
review route, report recipients and worker parents. Journal counts cover event actors
and selected structured projection fields, including message endpoints, wakes, work
owners, questions, holds and handoffs. Counts include closed records. The
`events.roleReferences` count includes each matching event once, including nested
review wake plans, `claudeRoles` arrays, unread endpoints, retention owners and
policy scopes. The command does not search free text or print message bodies or
native conversation IDs. Both inventory and restore verification reserve the
destination names `game-coordinator` and `delivery-kit` even when history has
been reduced. These keys determine historical reminder and runner routing.

The scan reopens the selected journal and compares a fresh replay with the initial
sequence, hash and history coverage. A prepared batch blocks inspection under the
shared reader lock, even if its manifest is already published. The scan neither
syncs nor recovers that batch. Treat `journal-prepared` and `journal-changed` as incomplete
inventories. Retry after the responsible writer has resolved the interruption or
the journal is stable. Two observations cannot fence concurrent writers.

Exit 0 means the bounded scan found no local blocker. Exit 1 covers collisions,
unavailable or changed inputs and unverifiable full history after compaction or reset.
Absent journals stay absent. Missing or mixed modes exit 2.
The report always sets `canApply` to false. External consumers, transport, work files
and independent archives remain unchecked. An inventory cannot establish a safe cutover
or replace a replay-compatible identity mapping and coordinated writer fence.

### Verify a restored workspace

```sh
coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256
```

Use an independent, read-only restore. The first name is the stored shared role
and the second is the proposed public name. This mode uses the explicit directory
and never follows the coordinator environment, Git metadata, external state pointer
or app repository paths. It refuses the origin recorded in the copied authority
marker and any ancestor or descendant of that path. Keep the marker and source
fence unmodified. Use real directories and regular files without symlinks.

Supply an independently approved JSON file outside the restore. Pin its exact bytes
with a separately obtained lowercase SHA-256, including any trailing newline. The
operator is responsible for the provenance of that pin. The command cannot grant
approval or infer the expected values from the copy under inspection.

The evidence object has exactly these fields.

| Field                                | Approved value                                                          |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `schema`, `kind`                     | Number `1` and string `role-rename-restore`                             |
| `storedRole`, `publicRole`           | Exact positional names, in order                                        |
| `targetAbsent`                       | Boolean `true` for the local checks below                               |
| `authorityDigest`                    | Canonical digest of `coordination-authority.json`                       |
| `configDigest`                       | Canonical digest of the workspace configuration as stored               |
| `registryDigest`, `registryRevision` | Canonical digest of `registry.json` and its numeric revision            |
| `routeDigest`                        | Canonical digest of `route.json`, or of JSON `null` for an absent route |
| `selection`                          | The approved active selector's `id`, `digest` and `head` only           |
| `head`                               | Final journal head including the surviving tail                         |

Both heads contain exactly numeric `seq` and lowercase hexadecimal `hash`. Canonical
digests use SHA-256 of the kit's UTF-8 canonical JSON with recursively sorted object
keys, preserved array order, compact separators and no trailing newline.

The restore must contain one workspace configuration and its state directory,
including the registry, selected schema 4 checkpoint with a generation reset,
old-writer fence and surviving tail with its committed companions. Verification
checks the original authority binding, active source conversation, exact approved
inputs and two independent replays. It refuses prepared batches and reservations
without recovery or directory sync. It checks the proposed name against configured
and registered roles, local handoff and role directories, explicit review routing
and structured references in surviving events and projections.

Exit 0 means these scoped checks matched twice. The report includes the surviving
head, reduction count, reset boundary, structured source counts and reconstructed
coordinator versus quarantined reminder counts. Exit 1 reports a blocker. Both
results set `incomplete: true`, `apply: false` and `canApply: false`. Exit 2 indicates
invalid usage. Retired content, historical companion files, external reports and
routes, work files, transport and activation remain outside this check. The original
dry run retains `full-history-unverified`. Plain verification creates no files.

### Prepare and check a role mapping plan

Use these options on the same independent restore to review the impact of a public
name before any change. Create an empty, private directory outside both the restore
and the recorded origin. Keep the evidence file separate.

```sh
coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --prepare-mapping PLAN_DIR

coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --check-mapping PLAN_DIR --expect-mapping PLAN_SHA256
```

Preparation writes only `PLAN_DIR/role-mapping.json` (mode 0600). Save the returned
`mapping.mappingSha256` independently for the reviewer. The pin covers canonical
JSON plus one newline. Preparation locks the directory, syncs a temporary file,
revalidates the restore and publishes by exclusive hard link. An intervening
file blocks publication. Preparation removes its temporary name and syncs the
directory. Retry the identical prepare command after interruption. A retry can
finish an interrupted link pair only when both names identify the same file
with the exact expected bytes. Use a new empty directory for a changed plan.

Checking is read-only. It repeats both replays and reads back the plan file to
compare its exact bytes with the pinned reconstruction. It never syncs or
repairs the directory. Keep the restore immutable throughout both commands.
If newly recognised role references change the audit, review the findings and
prepare a new plan with a new pin. Schema 1 binds the approved evidence,
surviving checkpoint and head, registry revision, projection digest and stored
and public role names. Review `mapping.audit` for bus owners, review routing,
pending questions, holds, handoffs, open work, open messages and the question
and hold guard under the public name. Plain verification remains available
without any reports input.

For a schema 2 review route, append both flags below to **each** mapping command.
An absent route or a schema 3 route rejects these flags.

```sh
--reports-evidence REPORTS_FILE --expect-reports REPORTS_SHA256
```

Provide a separately approved JSON extract outside both workspaces and the plan
directory. Pin its exact bytes, including any newline. Use only these five fields.

- `schema` is 1 and `kind` is `role-rename-reports`.
- `host` is the exact route host. `evidenceSha256` equals the approved restore pin,
  which covers the route digest, registry and journal evidence.
- `reports` is the host's schema 1 Delivery Kit reports object, including
  `scheduledTicks`, `recipient` and `workerParents`, with optional `project`.

This migration requires the stored role as recipient. Active targets must exclude
it. Each worker parent must resolve to a distinct canonical conversation ID.
The plan records the reports pin and public endpoints. A changed extract requires
a new plan. The verifier never follows app paths or proves consumer adoption.
See [identity recovery](registry.md#recover-a-restored-identity) for programmatic use.

Exit 0 confirms the restored audit only. The plan names `restored-audit` as its
sole consumer. See `mapping.audit.activationBlockers` and the
[registry design](../design/registry.md#stable-role-identity) for remaining gates.
There is no apply command. Runtime resolution, stored keys and routing stay unchanged.

### Qualify a stale accepted transfer

Use this only on the [independent restore](#verify-a-restored-workspace). Preserve
the exact transfer entry, marker and checkpoint location. Restore that location
faithfully, including an absent checkpoint. Never remove a checkpoint to qualify.

```sh
coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --inspect-transfer MARKER
```

Inspection returns `transfer` with the zero-based registry index, marker,
canonical prior-entry digest (`priorSha256`), revision, restore pin, absence checks
and the ordered role authorities. It reports no native IDs and grants no approval.
Check these against independent acceptance and current authority records.
If they cannot be reconciled, stop with the original entry intact.

Supply an independently approved JSON file outside the restore, origin and plan
directory. Pin its exact bytes through the approval channel. Its only fields are
`schema` (1), `action` (`approve-transfer-supersession`), `decision` (the authorising
`q-` ID), `evidence` and `evidenceSha256` (the canonical JSON digest of
`evidence`, without a newline). The complete evidence object has these fields.

- `restoreSha256` is the exact restore evidence pin. `reportsSha256` is the
  schema 2 reports pin, otherwise JSON `null`.
- `registryRevision` is the exact numeric revision. `prior` is the original
  transfer object with `marker`, `from`, `to`, `phase` (`accepted`), `roles` in
  original order and `checkpoint`. Do not add the index or prior digest.
- `acceptedAt` is the independently established acceptance time in UTC
  (`YYYY-MM-DDTHH:mm:ss.sssZ`), no later than the registry update. Do not infer
  it from a session or file timestamp.
- `authorities` is the exact inspected array in transfer order. Each entry
  contains `role`, effective `harness`, canonical registry role digest `roleDigest`,
  and the latest matching session's `sessionAt`, `sessionSeq` and `sessionHash`.
  Every session must be later than acceptance.
- `checkpointAbsent` and `journalHandoffAbsent` must both be true.
  `externalHolds`, `externalConsumers` and `unknowns` must each be empty arrays
  after independent clearance. The pin attests to those findings. The verifier
  cannot query external readers or authenticate the approver.

```sh
coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --prepare-mapping PLAN_DIR \
  --supersession APPROVAL_FILE --expect-supersession APPROVAL_SHA256

coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --check-mapping PLAN_DIR --expect-mapping PLAN_SHA256 \
  --supersession APPROVAL_FILE --expect-supersession APPROVAL_SHA256
```

For schema 2 routes also append `--reports-evidence REPORTS_FILE --expect-reports REPORTS_SHA256`
to both mapping commands. Preserve the independently supplied approvals for
restart. The versioned record at `mapping.audit.supersession` binds the original
entry and approval to this plan. Only this entry is excluded from the migration
handoff blocker. Missing or different pins cannot verify the plan. A fresh
audit without supersession still sees the accepted transfer. Exit codes and
`canApply: false` remain unchanged.

### Carry forward an unresolved accepted transfer

Use this alternative only with explicit approval to preserve the original
acceptance as unresolved history. The prior entry stays `accepted`. The detached
audit evaluates present authority separately. It makes no claim about the
historical acceptance time or historical clearance.

Run [transfer inspection](#qualify-a-stale-accepted-transfer) first. Provide a
new, independently pinned approval file. A supersession approval cannot be
reused. The only top-level fields are `schema` (1), `action`
(`approve-unresolved-transfer-carry-forward`), the authorising `decision` ID,
`evidence` and its canonical digest `evidenceSha256`. Supply these evidence fields.

- `prior`, `registryRevision`, `restoreSha256`, `reportsSha256`, `authorities`,
  `checkpointAbsent` and `journalHandoffAbsent` use the same exact values and
  checks as supersession.
- `acceptedAt` must be JSON `null`. `historicalClearance` must be `"unknown"`.
- `currentHolds`, `currentConsumers` and `currentUnknowns` must each be empty
  arrays. These attest to independent checks for current dependencies on this
  transfer. Confirm current authority for every member. A registry binding or
  a session record alone cannot establish external clearance.

```sh
coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --prepare-mapping PLAN_DIR \
  --carry-forward APPROVAL_FILE --expect-carry-forward APPROVAL_SHA256

coordination-kit role rename game-coordinator app-coordinator \
  --verify-restored DIR --evidence FILE --expect-evidence SHA256 \
  --check-mapping PLAN_DIR --expect-mapping PLAN_SHA256 \
  --carry-forward APPROVAL_FILE --expect-carry-forward APPROVAL_SHA256
```

Schema 2 routes still require the separately pinned reports extract on both
commands. The audit records `mapping.audit.unresolvedTransfer`, excludes only
that entry from the open-handoff count for migration qualification and lists
both historical unknowns in `unchecked`. All current handoff, hold, consumer,
registry and writer checks still apply. For programmatic recovery pass
`carryForward: { file: approvalFile, expected: approvalSha256 }` in place of
`supersession`. The modes are mutually exclusive. No command activates a name.
See [cutover limits](../design/registry.md#cutover-and-recovery-boundary).

## IDs and store paths

Place the ID directly after the verb. Optional IDs retain their defaults. For example,
use `question answer q-1 --text Yes`, `hold release h-1` and `handoff state h-1 prepared`.
Named references such as `--work` and `--policy` keep their meanings.

Use `help store compaction` or `help store history reset` to explore maintenance commands.

- `store compaction plan|reserve|cancel|prepare|activate`
- `store compaction policy set|revoke|list`
- `store compaction archive read`
- `store history prune`
- `store history reset plan|prepare|activate|retire`

## Command forms

Use `docs audit [--area TOPIC] [--format markdown|json]` to check committed local links and list
marked rules. Use `docs compact [--plan] [--area TOPIC] [--format markdown|json]` to prepare
reviewable changes. Both accept the repository as `--root`. See the [documentation guide](../guides/project-documentation.md).

| Command                                                                                                                                                                                                                                                                                                   | Purpose                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `msg send [UUID] --to ROLE (--body-file FILE \| --body TEXT) [--intent queue\|unblock] [--link KIND=REF]...`                                                                                                                                                                                              | Store a message, then attempt one guarded wake; see [store](store.md#message-lifecycle).                                           |
| `msg inbox [--include-body] [--all]`                                                                                                                                                                                                                                                                      | List your undelivered and open store messages and record them `delivered`.                                                         |
| `msg inbox --peek`                                                                                                                                                                                                                                                                                        | Read the current role's unread IDs and wake metadata without recording delivery.                                                   |
| `msg done ID [--work WORK_ID] [--superseded-by ID] [--question SAFE_ID] [--evidence REF]...`, `msg retain ID --reason TEXT [--until ISO_TIMESTAMP \| --next-review \| --next-boundary TEXT] [--owner ROLE] [--evidence REF]...`                                                                           | Record your own message disposition with optional evidence.                                                                        |
| `msg transfer ID --to work:REPO:ID\|question:ID\|message:ID --evidence REF [--acceptance MESSAGE_ID]`                                                                                                                                                                                                     | Close a collected original and record its still-live destination and owner in one write.                                           |
| `msg status ID`, `msg history [--role ROLE] [--since ISO_TIMESTAMP] [--limit N]`                                                                                                                                                                                                                          | Read a message's metadata and wake evidence, or message events in order, without bodies.                                           |
| `msg status ID --include-body`                                                                                                                                                                                                                                                                            | Read one exact body as a workspace operator without recording delivery.                                                            |
| `msg history --include-body [--role ROLE] [--since ISO_TIMESTAMP] [--limit N]`                                                                                                                                                                                                                            | Message events with available message bodies; see [store](store.md#message-history).                                               |
| `question open [SAFE_ID] --title TEXT [--work WORK_ID] [--message UUID] [--option LABEL]...`, `question answer SAFE_ID [--work WORK_ID] --text TEXT [--by user\|ROLE] [--supersedes D<N>]`, `question cancel SAFE_ID --reason TEXT`, `question list [--role ROLE] [--state pending\|answered\|cancelled]` | Pending prompts owned by your role and their decisions; see [questions](store.md#questions-holds-and-decisions).                   |
| `question project SAFE_ID [--work WORK_ID] [--store-only]`                                                                                                                                                                                                                                                | Link or retry an answer, or permanently keep a linked unnumbered answer in the store.                                              |
| `question close-legacy SAFE_ID --reason TEXT --approval REF`                                                                                                                                                                                                                                              | Close your own pending question opened under Codex, citing the user approval; see [questions](store.md#questions).                 |
| `hold set SAFE_ID --scope work:WORK_ID\|role\|app:ID --reason TEXT`, `hold release SAFE_ID`, `hold list [--role ROLE] [--state active\|released]`                                                                                                                                                         | Holds owned by your role; see [holds](store.md#holds).                                                                             |
| `hold policy-set SAFE_ID --scope SCOPE --reason TEXT --approval REF`, `hold policy-release SAFE_ID --approval REF`                                                                                                                                                                                        | Record or release an exact user policy hold with policy authority.                                                                 |
| `session start`                                                                                                                                                                                                                                                                                           | Record your session start, rebind after Claude `/clear`, print binding and counts; see [sessions](store.md#sessions-and-handoffs). |
| `handoff open [ID] --scope ROLE\|all... --to claude\|codex`, `handoff state ID prepared\|sent\|completed\|cancelled`, `handoff ready [SAFE_ID]`, `handoff active [SAFE_ID]`, `handoff show [ID]`                                                                                                          | A harness handoff record; see [handoffs](store.md#sessions-and-handoffs).                                                          |
| `decision list [--work WORK_ID] [--role ROLE]`                                                                                                                                                                                                                                                            | Read decision records in recording order.                                                                                          |
| `store export --since ISO_TIMESTAMP`, `store rebuild`                                                                                                                                                                                                                                                     | Export for rollback, verify the chain and rebuild projections; see [store](store.md).                                              |
| `store retire [--dry-run]`, `store retire --apply`                                                                                                                                                                                                                                                        | Import open requests and archive frozen protocol state; see [retirement](store.md#retirement).                                     |
| `request close SAFE_ID --reason TEXT [--work WORK_ID]`                                                                                                                                                                                                                                                    | Close your own imported request; see [requests](store.md#requests).                                                                |
| `store import --approval-ledger FILE [--dry-run]`                                                                                                                                                                                                                                                         | Map the approval ledger to work evidence, retained items and holds; see [approval-ledger import](store.md#approval-ledger-import). |
| `claude ready [--app ID]... [--role ROLE]...`, `codex ready [--app ID]... [--role ROLE]...`                                                                                                                                                                                                               | The handoff readiness probe, optionally scoped; see [readiness](registry.md#readiness-probe).                                      |
| `harness ready [--app ID]... [--role ROLE]...`                                                                                                                                                                                                                                                            | Read-only readiness using each selected role's effective harness.                                                                  |
| `harness select --harness claude\|codex\|default --expected-revision N [--app ID]... [--role ROLE]...`                                                                                                                                                                                                    | Atomic selection for at least one explicit app or role, without activation.                                                        |
| `harness doctor --app ID ... [--role ROLE ...]`, `harness doctor --role ROLE ...`                                                                                                                                                                                                                         | Diagnose explicitly selected roles without sending or activating.                                                                  |
| `claude channel [--app ID]... [--conversation UUID] [--poll-seconds N]`                                                                                                                                                                                                                                   | The stdio MCP server the Claude recipient session starts.                                                                          |
| `review deliver --app ID --slot ISO_TIMESTAMP`                                                                                                                                                                                                                                                            | Deliver one slot's scheduled review once; see [review](review.md#cli-seam).                                                        |
| `review show [--app ID] [--slot ISO_TIMESTAMP]`                                                                                                                                                                                                                                                           | Print a stored brief's full record; see [stored brief](review.md#stored-brief).                                                    |
| `events ingest --app ID`                                                                                                                                                                                                                                                                                  | Ingest the runner's event log into the store; see [runner events](store.md#runner-events).                                         |
| `status [--scope SCOPE] [--since ISO_TIMESTAMP] [--state STATE]... [--audit] [--verify-since ISO_TIMESTAMP] [--format json\|markdown]`                                                                                                                                                                    | Read-only status of every registered repository's work items; see [status](#status).                                               |
| `work check [--decisions] [--root DIR]`, `work report [--root DIR]`                                                                                                                                                                                                                                       | Validate a repository's work files and report their state; see [work files](work-files.md).                                        |
| `work start ID [--parent REPOSITORY:WORK_ID] [--dispatch SESSION_OR_CHECKOUT]`, `work evidence ID --stage STAGE --sha SHA [--ref REF]`                                                                                                                                                                    | Start your approved item, or record a stage commit; see [work records](store.md#work-records).                                     |
| `work block ID --reason TEXT [--owner ROLE]`, `work unblock ID`, `work ready ID`, `work finish ID`                                                                                                                                                                                                        | Record your item blocked, unblocked, ready, or finished. Finish verifies shipment when required.                                   |
| `work show ID`, `work history ID`                                                                                                                                                                                                                                                                         | Read an item's owner, store record and covering holds, or its work events.                                                         |
| `graph [--work [REPOSITORY:]ID] [--depth N] [--format json\|dot]`, `graph why --decision ID`                                                                                                                                                                                                              | The live decision graph and supersedes chains; see [decision graph](store.md#decision-graph).                                      |
| `help`, `--help`, `--version`, `--version --json`                                                                                                                                                                                                                                                         | Usage, the version, and the version with the `dist/cli.js` sha256 as one JSON line.                                                |

## Standalone setup and work files

- `init [--project ID] [--role ROLE]` sets up a primary standalone checkout.
  It infers the project ID, defaults to the `maintainer` role and leaves review
  disabled. It establishes the project config, local registry, `docs/work/`,
  and the managed section in local project instructions. It reports the separate
  registration and startup commands.
- Configure [review stages](configuration.md#candidate-review) in `coordination-kit.json`.
  Override AI on `task propose` with `--ai-review required` or `--ai-review off`.
  Run `task review ID --head SHA [--base SHA]` before `task ready` when required.
  For a PR stage, use `task open-review ID` or `task link-review ID --number N`
  after ready. The forge handles approvals. Run `task verify ID` after merge.
- Standalone `task` commands can run without native session registration. Register roles for
  role routing and actions attributed to a native session. Task approval references, recorded
  ownership and review evidence remain part of the lifecycle.
- `task work-file ID [--write [--worktree PATH]]` prints the approved snapshot by
  default. Write mode creates a new file in the current checkout or explicitly selected
  worktree, refuses an existing destination and returns its path as JSON.
  The selected worktree must belong to the primary repository.

## Task and work discovery

Quote the description so it is one argument. Use a standalone primary checkout as the root
for `task find DESCRIPTION [--owner ROLE]`. Use the shared coordinator as the root for
`work find DESCRIPTION [--scope SCOPE] [--owner ROLE]`.

```sh
coordination-kit --root /path/to/project task find "Validate input" --owner implementation
coordination-kit --root /path/to/coordinator work find "Report latency" --scope app:dashboard
```

Work discovery uses the same [scope names as status](#status), including `all`, `workspace`,
`app:ID`, `kit:ID` and `role:KEY`. It defaults to `all`. Use `--owner ROLE` to narrow either
command to an exact role.

The JSON result has `schema: 1`. Its `status` is `match`, `ambiguous`, `no-match` or
`unavailable`. The `match` field gives the best tier. An exact ID (`id`) takes precedence,
then a title normalized for Unicode, case and spaces (`title`), then all query tokens in the title
or ID (`tokens`). With no match type, `match` is `null`. The `matches` list contains the
best tier only, sorted by canonical ID, with recorded evidence. Standalone results include the task
records and scoped holds and questions. Shared results include status records with `workOwner`,
plus top-level `pendingQuestions`, `activeHolds` and `availability`.

Both commands read local records only, with no fetch. A complete lookup exits 0 for `match`,
`ambiguous` or `no-match`. An incomplete source returns `unavailable` and exits 1. Any matches
in that result are partial. Invalid usage exits 2. Resolve ambiguous matches to an exact ID, and
confirm approval and ownership before acting.

## Skills sync

`skills sync --harness codex|claude [--scope project] [--adopt SKILL=SHA256]...` installs or
updates lifecycle and status from the running CLI release.
Choose a harness with `--harness`. Scope defaults to `project`, the only supported value.
Use the project's primary checkout as `--root`.
Standalone `project register` syncs the same set for the registered harness. Install session
and agent-cleanup individually when needed.

Existing manifests keep managing handoff and recovery, including interrupted updates.
Fresh syncs skip these legacy entries unless explicitly adopted. Installing session leaves
both legacy files and their manifest entries intact.

The manifest records the managed files. Track `.agents/skills/.coordination-kit.json` for Codex
or `.claude/skills/.coordination-kit.json` for Claude with the installed skills.
A differing unmanaged file or a change to a managed file conflicts. Inspect the file and its
reported SHA256 before authorizing a replacement. Pass one `--adopt SKILL=SHA256` per approved
conflict, using the skill alias and the exact digest of the reviewed file.

Sync returns `status: "synced"` with each skill's `skill`, `path`, `sha256` and `action`.
A conflict exits 1 and returns `status: "conflict"`, the harness, manifest and conflict entries.
Each conflict includes its path and reason, and may also include its skill alias and SHA256.
Registration reports sync in `skillSync`. A conflict or unavailable sync produces a warning
while preserving the registered binding. Resolve it with explicit sync.

## Skills install

`skills install SKILL --harness codex|claude [--scope project]` installs one skill bundled with
the current CLI release. Choose a harness with `--harness`. Scope defaults to `project`.
Use `--root DIR` to select the project explicitly.

| Skill           | Folder name              | What it covers                                         |
| --------------- | ------------------------ | ------------------------------------------------------ |
| `lifecycle`     | `coordination-lifecycle` | Approved standalone tasks through verified landing.    |
| `status`        | `coordination-status`    | Read-only status in standalone and shared workspaces.  |
| `session`       | `coordination-session`   | Recovery and separately authorized harness transfers.  |
| `handoff`       | `coordination-handoff`   | Legacy entry for cross-harness transfers.              |
| `recovery`      | `coordination-recovery`  | Legacy entry for exact-session recovery.               |
| `agent-cleanup` | `agent-cleanup`          | Explicitly requested cleanup of agent-owned resources. |

Use `skills install session --harness claude` or substitute `codex`. Recovery reuses the
exact registered conversation. A replacement needs separate approval. Cross-harness handoff
requires a shared workspace, explicit scope, target acceptance, revision-checked selection
and activation. Workspace launch procedures stay with the consuming project.

Codex skills go under `.agents/skills/` and Claude skills go under `.claude/skills/`, relative
to the Git root. Each skill folder holds its `SKILL.md`.

An identical file makes the command a no-op. If the target has different contents, the installer
stops and preserves it for review. Install separately from `init` or copy the release's bundled
skill to the corresponding path yourself. See [standalone setup](../guides/getting-started.md#set-up-a-standalone-project).

## Options and refusals

Every command parses its options strictly. An unknown option, an option without its value or a
single-value option given more than once is a usage error, exit 2. Only the options that `--help`
shows with `...` repeat, such as `--link`, `--option`, `--depends-on` and `msg done --evidence`.

The store, `task`, `work` and `graph` verbs share one wrapper.
The family is `store` for the `msg`, `store`, `question`, `hold`, `decision`, `request`,
`session` and `handoff` verbs, `work` for `work start|evidence|block|unblock|ready|finish|show|history`
and `graph` for `graph` and `graph why`. The `task` family covers the standalone task verbs.

- **Positionals:** exactly the ones the form names (`ID`), else none.
- **Usage errors:** a blank option value or positional is also a usage error. The first stderr line
  is `coordination-kit: invalid_FAMILY_options (COMMAND)`. Safe guidance follows and the command
  exits 2.
- **Refusals:** exit 1 with `coordination-kit: CODE` on stderr, where `CODE` is the store refusal
  code, else `FAMILY_operation_failed`. A refusal that carries a short reason prints it after the
  code, such as `coordination-kit: session-held: phase held`.
- **Output:** one JSON object on stdout, or DOT for `graph --format dot`.

## Filesystem compaction commands

- `store history prune` previews exact no-copy pruning and its peak storage use.
  `--retire-projections` adds verified obsolete projections. `--target-bytes BYTES` reports
  one-time cleanup progress. `--retire-wake-receipt UUID` handles one checkpointed Codex receipt
  as a separate exact plan. See the [pruning procedure](store.md#prune-closed-message-history-without-a-copy)
  for apply and recovery.
- `store compaction plan` reports history windows, measured bytes and protected reasons at the
  selected journal head. It writes nothing.
- `store compaction reserve REQUEST_UUID --head-seq SEQ --head-hash SHA256 --registry-revision REVISION`
  blocks reservation-aware journal writes at the exact head and reports its acquisition `nonce`.
  Activation refuses while another acquisition holds the writer.
- `store compaction prepare --restore DIR --evidence FILE --receipt NEW_FILE`
  qualifies the evidence's selection on an independent restore at its head, the base head,
  checks that the live journal through that head matches the restore and writes a new
  schema 2 external receipt. It takes no reservation, so writes continue while approval is
  pending. The receipt and output carry `baseHead` and `selectionDigest` instead of a checkpoint
  `digest` and `head`.
- `store compaction activate RECEIPT_ID --restore DIR --evidence FILE --receipt FILE --approval REF`
  reserves the live head for the duration of the command, qualifies the approved selection
  again over the full history to that head, then fences the source and selects the checkpoint
  built at that head. Events after the base head stay unreduced. The output is the receipt with
  `approval` and `checkpoint: {digest, head}`. It refuses with `compaction-receipt-unsupported`
  for a schema 1 receipt, `checkpoint-restore-mismatch` when the live journal through the base
  head differs from the restore, `compaction-selection-changed` when a later write protects a
  selected original, and `compaction-custody-changed` with the reason `authority`, `selection`
  or `writer` when the file authority, selected checkpoint or writer reservation changed. A
  refusal before the permanent fence releases the reservation it took or adopted. A retry adopts
  the reservation of an interrupted activation with the same receipt ID.
- `store compaction cancel REQUEST_UUID --nonce ACQUISITION_UUID --head-seq SEQ
--head-hash SHA256 --registry-revision REVISION` releases the exact reservation before permanent
  fencing. `released` reports whether a reservation was recorded. It does not revoke a prepared
  receipt.

For reservation, preparation, activation and cancellation procedures, see the
[filesystem compaction runbook](store.md#filesystem-compaction-runbook).

### One-time closed-history compaction

- `store compaction plan --closed-history APPROVAL_REF --cohort ABSOLUTE_FILE --cohort-sha256 SHA256 --restore ABSOLUTE_DIR`
  plans against an independent restore. The schema 1 result is `kind: "closed-history-compaction-plan"` with
  `head`, `registryRevision`, `window`, `cohortSha256`, `selected` and `excluded`. It includes a replay
  equivalence summary in `replay` and a schema 3 recipe in `evidence` that binds `baseHead`. Both
  fields are `null` when the selection is empty.
- `store compaction prepare --closed-history APPROVAL_REF --cohort ABSOLUTE_FILE --cohort-sha256 SHA256 --restore ABSOLUTE_DIR --evidence ABSOLUTE_FILE --receipt ABSOLUTE_FILE`
  verifies the exact approved scope against the independent restore and the live journal
  through the base head, without a reservation.
- `store compaction activate RECEIPT_ID --closed-history APPROVAL_REF --cohort ABSOLUTE_FILE --cohort-sha256 SHA256 --restore ABSOLUTE_DIR --evidence ABSOLUTE_FILE --receipt ABSOLUTE_FILE --approval EXACT_ACTIVATION_REF`
  rechecks the approval, evidence, restore and receipt, then reserves the live head and
  qualifies the selection again as the ordinary activation does, including replay equivalence,
  before selecting the checkpoint.

Supply the same audited cohort file and SHA256 of its raw bytes to all three commands. Both
inventory arrays cover cohort members only. Eligibility uses the full restored history, and at
activation the full live history. Prepare and activate use the same exact existing user decision
reference. Activation also requires approval for the exact prepared receipt.
See the [one-time runbook](store.md#one-time-closed-history-compaction).

### Standing closed-history policy

- `store compaction policy set POLICY_ID --scope all|role:ROLE|app:APP --window COUNT --min-age-days DAYS --approval USER_APPROVAL_REF`
  records a policy, or amends an active one as its next revision, and prints
  `{schema, duplicate, policy}`. Set `--window 0 --min-age-days 0` to opt in to expiring eligible
  bodies without a count or age floor. Positive windows must be at least 100. A zero window
  requires a zero minimum age.
- `store compaction policy revoke POLICY_ID --approval USER_APPROVAL_REF` revokes it
  permanently.
- `store compaction policy list` prints `{schema, policies}` and takes no caller.
- `store compaction plan --policy POLICY_ID` prints a schema 1 result with
  `kind: "closed-history-compaction-preview"` using the selected checkpoint and committed tail.
  Add `--restore ABSOLUTE_DIR` to run full qualification. See [preview a standing policy](store.md#preview-a-standing-policy).
- `store compaction plan --policy POLICY_ID --restore ABSOLUTE_DIR` derives the cohort from the
  policy and adds `policy` and `cohort: {count, sha256}`. Its recipe in `evidence` is schema 1
  with `kind: "closed-history-policy"`.
- `store compaction prepare --policy POLICY_ID --restore ABSOLUTE_DIR --evidence ABSOLUTE_FILE --receipt ABSOLUTE_FILE`
  writes a schema 2 receipt that adds `policy` and `cohort`.
- `store compaction activate RECEIPT_ID --policy POLICY_ID --restore ABSOLUTE_DIR --evidence ABSOLUTE_FILE --receipt ABSOLUTE_FILE`
  takes no `--approval`. Its output's `approval` is the policy's approval reference.

Plan, prepare and activate
refuse with `compaction-policy-missing`, `compaction-policy-revoked` or `compaction-policy-changed`
unless the revision active at the restore head is still active in the live journal.
See the [standing policy runbook](store.md#standing-closed-history-policy).

## Temporary artifact commands

- `artifact track --path ABSOLUTE (--work REPO:ID | --task ID | --operation message:UUID) --purpose TEXT --expires TEXT`
  records the exact disposable payload, its owner, and its existing workflow record.
- `artifact close --path ABSOLUTE --tracked-seq SEQ --evidence REF` records the owner's release
  and evidence reference for that tracking sequence.
- `artifact list [--owner ROLE] [--under ABSOLUTE_DIR]...` lists the latest ownership record per
  path, whether open or closed. Each supplied scratch parent also reports orphan candidates and
  unavailable paths separately, along with present paths that have a closed receipt.

See [temporary artifact ownership and cleanup](store.md#temporary-artifacts).

## Command semantics

- `work migrate [--archive FILE]` prepares local work offline. `work compact` selects terminal
  receipts offline. `work sync` exchanges work with the source repository branch
  `coordination-kit-work`. All three return schema 1 JSON with repository, items, receipts
  and tip. Sync adds a conflicts array. Exit 1 with conflicts means those IDs were isolated
  and unrelated items could sync. Other refusals exit 1 and usage errors exit 2. See
  [Share work through Git](../guides/standalone.md#share-work-through-git).

- `claude channel`: by default it serves the `reports.recipient` that every app (or each
  `--app`) names, and requires that role's effective harness to be `claude`. Apps that name
  different recipients stop it with exit 1. Select apps with one recipient or pass
  `--conversation`. With `--conversation UUID` it serves the one role whose effective Claude
  conversation is that ID, or is reached from it by `/clear` lineage
  ([Claude channel](review.md#claude-channel)). `--poll-seconds` defaults to 5. Without
  `--conversation`, an absent registry stops it with exit 1. It watches its role's
  [wake file](review.md#wake-files) and emits one notification per seq increase, so it keeps
  serving the role after `session start` rebinds it after `/clear`. The server identifies itself
  to the session as `delivery-kit-channel`, the name existing channel configurations use.
- `msg send`, `msg inbox`, `msg done`, `msg retain`, `request close` identify
  the caller through the [registry fence](store.md#writer-fence): `--native-id ID`, else
  `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` for the role's effective harness. `--worker NAME`
  is an unverified attribution. Each prints one JSON object; a refusal prints
  `coordination-kit: CODE` on stderr and exits 1, and a usage error exits 2. `msg send` takes the
  body from exactly one of `--body-file` (relative to the working directory, valid UTF-8) and
  `--body`, and `--link` values as `KIND=REF`, such as `work=ck-0017`. `msg history` lists at
  most `--limit` events (default 1000). `--since` takes an ISO 8601 instant.
  `msg send` also accepts [unbound senders](messages.md) for ordinary queued messages.
  `msg retain` defaults to the next scheduled review. A workspace without scheduled reviews
  requires an explicit boundary.
- `msg status ID --include-body` and `msg history --include-body` read available bodies
  without marking originals delivered.
- `question open|answer|project|cancel|close-legacy`, `hold set|release` identify the caller
  through the same registry fence. Only the owning role answers, projects, cancels or releases its
  own records (`not-owner`), from whichever binding the registry currently holds for it, on either
  harness. `question answer` records the answer and closes the question before Markdown writeback,
  and reports its projection status. Without a work ID it records the answer with no work item;
  `question project SAFE_ID --work WORK_ID` later supplies one and writes the decision. Use
  `question project SAFE_ID` to recover a failed or missing
  writeback. Before using `--store-only`, [upgrade every writer offline](store.md#store-only-upgrade).
  A refused `question answer` on a pending question adds a `Hint:` line saying the
  question stays pending and withholds wakes to its role. A changed work file is left unstaged for the role's next commit. `question cancel`,
  `question close-legacy`, `question answer` and `hold release` attempt one guarded wake for the
  caller, since the write may clear its last wake guard. `--option LABEL` is repeatable, 1 to 8
  labels. Repeated `--depends-on REPOSITORY:WORK_ID` fences those work items until the question
  closes, on either harness. The list verbs take no caller and read an absent store as empty.
- `question close-legacy` closes only a pending question opened under a Codex binding and cites
  the explicit user approval in `--approval`.
- In either harness, use `question open` before presenting the form and record the user's explicit
  answer on that ID. See [native prompt presentation and recovery](store.md#native-prompt-presentation-and-recovery).
- `hold policy-set` and `hold policy-release` require the exact user approval reference for the action. Policy IDs start with `policy-`. Set names one
  target as `role:ROLE`, `app:APP` or `work:REPOSITORY:WORK_ID`. Release names its exact policy
  ID. See [user policy holds](store.md#user-policy-holds).
- `session start`, `handoff ready` and `handoff active` identify the caller through the registry
  fence. Operators use `handoff open` and `handoff state` to manage the transfer.
  `session start` refuses a held role with `session-held: phase held` (or `source-held`).
  An unbound Claude caller without `--native-id` is rebound when its transcript proves a `/clear`
  of exactly one role's current Claude binding; the output then adds
  `rotation: {"from": OLD_ID, "revision": N}`. A registry changed since the read refuses
  `rotation-conflict`. See [rebind after /clear](store.md#rebind-after-clear).
  `handoff show` takes no caller and prints the latest handoff when you omit the ID.
- `review deliver` and `events ingest`: the runner seam. Each prints exactly one
  typed JSON line and exits 0 for every typed result, 2 for a usage error and 1 for an internal
  failure, with nothing on stdout. `--slot` is an ISO 8601 minute start with an offset. A repeated
  `review deliver` for a slot prints the recorded result. SIGTERM observed before review
  processing starts exits 1 without writing a brief or printing a result to stdout. See
  [same-slot recovery](review.md#stored-brief) and [runner events](store.md#runner-events).
- `review show`: prints the recorded brief for `--slot` (default: the latest) of `--app`
  (default: any app) as one JSON line. It exits 1 with `brief-missing` when there is none.
- `store retire` defaults to a dry run, which takes no caller and writes nothing. The optional
  `--dry-run` flag uses the same preview. Use `--apply` to perform the retirement. See
  [retirement](store.md#retirement).
- `store compaction archive read MESSAGE_ID --receipt ABSOLUTE_FILE` verifies the
  activated receipt and its independent restore before returning one original body.
  It writes nothing. See
  [one-time legacy archive](store.md#one-time-legacy-archive).
- `--version --json` prints `{"schema":1,"version":V,"distSha256":H}`, where `H` is the sha256 of
  the running `dist/cli.js` bytes, or 64 zeros from source. Plain `--version` prints `V` alone.
- `work check` and `work report`: `--root` names the repository, not the coordinator.
  See [work files](work-files.md).
- The `work` store verbs also read `--root` as the repository and take the coordinator from
  `--coordinator-root`, `COORDINATION_KIT_ROOT` or `DELIVERY_KIT_ROOT`. Writes identify the caller through the
  [registry fence](store.md#writer-fence) and accept only the item's owner. Each prints one JSON
  object with `duplicate` and the `record`; a refusal prints `coordination-kit: CODE` on stderr and
  exits 1, and a usage error exits 2.
- The owner runs `work finish ID` once to close approved work using
  [the existing evidence for the exact work ID and merged SHA](work-files.md#close-on-shipment).
  The recorded finish supplies the done status. For app or kit work, or
  any declared `shipment` boundary, it verifies shipment before recording done
  (`work-shipment-unverified` when evidence is missing).
  Existing `done`, `superseded` and `cancelled` files are also accepted.
  A `superseded` item needs a successor on `main` that names it in `supersedes`
  (`successor-missing` otherwise). See [finish](store.md#finish).
- `work finish ID --previous-repository REPOSITORY` finishes compatible dual records after a
  verified checkout rebind. Use the exact previous repository name and mark the file `done`
  on `main` first. See [work record continuity](store.md#finish).
- `graph`: `--root` names the coordinator. `graph --format dot` prints DOT instead of JSON.

## status

`status` reads every distinct Git repository behind the registry's roles and reports current work,
recorded pending questions, active holds, unmatched legacy requests and recent work activity.
It writes nothing and uses no network: repositories are read through local
refs only (`main` and, when present, `origin/main`), with no fetch or checkout, and the
coordinator state is read once. `--root` names the coordinator, as for the other non-work
commands.

- **Repositories:** each role's registered worktree resolves with `git rev-parse` to its common Git
  directory, whose parent is the repository; when the worktree is missing, the role's app or
  kit path in the [workspace configuration](configuration.md#workspace-configuration) is tried.
  Roles sharing a repository are listed together. The repository kind is `game` for a configured
  app, `kit` for a configured kit, `coordinator` for the coordinator root, else `other`.
- **Reads:** per repository, one `git log` over `main` and `origin/main` (parents, committer dates,
  messages, changes against the first parent with rename detection, and release tags) and one
  first-parent `git log -p` over `docs/work/` on `main` with unbounded context, whose diffs show
  each change of front-matter status and whose newest diff of each file holds its
  current text. The store is read once and each game's bus outbox directory once. The number of Git calls does not depend on the number of items.
- **Items:** each `docs/work/<id>.md` on `main` (front matter `id`, `title`, `status`, `approved`,
  `supersedes`), joined with the [imported requests](store.md#requests) whose ID is the item's ID
  or whose `work` (or close `--work`) names it. An open imported request that no work file names
  appears as a `requested` item of its owner's repository (else the coordinator's).
  `unmatchedRequests` also identifies those imports explicitly, including recent closed entries
  without a matching work file. Their repository is null when the owner has no registered repository.
  Store work records with missing work files are shown with `workFile: null`.
- **Store:** a read-only snapshot of [work records](store.md#work-records), pending questions,
  unread originals, active holds and imported requests from the configured authority. An absent
  store reports `absent`. Each item carries its record as `store` (null without one).
  `pendingQuestions` reports stored wording, ordered options and the opening thread of a question
  with a Codex record when available. `unread` lists exact original IDs and wake evidence within
  the selection. Reading status leaves delivery and native prompts untouched.
- **Scope.** Use `all` for every repository, `workspace` for the workspace repository,
  `app:ID` for an app, `kit:ID` for a kit or `role:KEY` for work and records owned by that role.
  Unambiguous bare app IDs, kit IDs and role keys still work. When names collide, choose
  the explicit scope in the error. Use a prefix for app, kit or role IDs named `all` or `workspace`.
  A configured app or kit without a registered role reports `repository-role-unregistered`.
  The work commands and status both use the explicit `owner` if
  given, then the repository's only role, then the game's registered `design` role with Tech
  as the fallback.
- **Filters:** `--state` is repeatable and keeps items with any named status; `--state unverified`
  keeps done items whose delivery is unverified. The default Markdown digest
  counts closed evidence gaps separately. Use `--state unverified` for their
  details. JSON includes the items under the selected filters. `--since` time-filters `recentActivity`,
  `recentCompletions` and closed items. Open items, pending questions and active holds remain
  visible regardless of age. Activity uses the work-file update (or completion time for a closed
  item), verified landing and deployment, and linked store activity. A `last-deploy` time counts
  only for the commit it names, since it also covers every older commit. Completion records the
  transition to a closed state, including the replacement of superseded work or a store finish.
  `--audit` keeps user-originated items: a work file whose `approved` reference starts
  with `user`, or a linked request whose source reference starts with `user` or whose origin is
  `native-user`.

### Delivery evidence

- **Landing:** the latest `merged` work evidence supplies the exact integration revision when it
  resolves uniquely in the history of `main` or `origin/main` (`recorded-merge`). Work files
  without a [shipment path](work-files.md#close-on-shipment) or a recorded merge may use the first
  status change to `done` on the first parent of `main` (`done-flip`). An ID or exact title in a source commit
  supplies heuristic lineage (`id` or `title`). This ignores commits that only change `docs/work/`
  and `docs/design/` or add the item. An ID or title citation alone does not establish a landing.
- **On origin:** whether `origin/main` contains the landing commit; null without a landing or
  without a local `origin/main`.
- **Deployment:** the earliest deployment point that contains the landing commit.
  - A game's successful runner deploy event is read from the store using its exact SHA and event
    time. A skipped deployment remains a distinct runner outcome. Historical COMPLETE events are
    read from the store or legacy outbox. The runner's last deployed SHA
    (`last-deploy.sha` in the [app's bus directory](configuration.md#state)) is timed by the epoch seconds in `last-deploy`, or has a
    null time when that file is missing.
  - For work without a `shipment` field or recorded merge, a successful deploy or legacy COMPLETE
    work list can supply historical evidence (`deployed.matched` is `work-list`). When a merge is
    recorded, delivery must contain its resolved revision.
  - A deployment containing an ID or title citation is shown in
    `delivery.heuristicDeployment`. An ID or title citation does not establish that the item shipped.
  - A kit's points are its release tags (`vMAJOR.MINOR.PATCH`), each timed by its commit's
    committer date.
  - Ingest checks that a successful deployment or COMPLETE receipt names the
    same exact commit in its key and revision. Malformed receipts go to quarantine.
  - Git-only matching uses the history of `main` and `origin/main`. For recorded
    merge and shipment evidence on the same item, retained exact commit objects
    can also prove ancestry.
- **Shipment path:** `source` requires the exact merged revision on `origin/main` and `verified`
  evidence for that same revision (`deliveryEvidence: "source"`). `release` uses a release tag or
  `published` evidence. `deployment` uses a runner deployment or `deployed` evidence. Both require
  that evidence to cover the recorded merge. A done item with an explicit shipment path remains
  unverified until its exact evidence is available.
- **Store evidence:** store stage evidence is preferred to Git. When a work file omits `shipment`,
  `deployed` counts as deployment, as does `published` for a kit. Missing or
  divergent commit objects leave the recorded shipment unverified. `deliverySource.landing` and
  `deliverySource.deployment` name the source (`store`, `git` or null).
- **Verification:** an item with release or deployment evidence has `deliveryVerified: true` and
  `deliveryEvidence: "deployed"`. A historical `done` item without a shipment path or evidence is
  checked against its done commit (the `done-flip` commit, else the work file's latest commit) and the cutoff, which
  `--verify-since ISO_TIMESTAMP` sets and which defaults to `2026-11-19T02:00:00Z`. Before the
  cutoff it reads
  `deliveryVerified: null` and `deliveryEvidence: "assumed"`; at or after it, it reads
  `deliveryVerified: false` and `deliveryEvidence: null`. Other items, and `done` items in a
  repository with no deployment channel, read null for both.

### Status precedence

A work-file item takes the first that applies:

1. `superseded`: front matter `superseded`, or another work file that is not `proposed`,
   `declined` or `cancelled` names it in `supersedes`; `replacement` is that file's ID, else null.
2. `cancelled`, `declined`: the front-matter status.
3. `done`: a recorded finish for approved work, or a work file marked `done`.
4. `deployed`: deployment evidence for an item whose front matter is not `done`.
5. `landed`: a landing commit for an item whose front matter is not `done`.
6. `in-progress`: front matter `approved` and started: a store record with a start, or a linked request in `started`, `blocked`, `waiting`, `ready`, `checked`,
   `integrated` or `delivered`.
7. `approved`: front matter `approved`.
8. `proposed`: front matter `proposed` or any other value.

A store record whose repository or work file cannot be read keeps its own item: a finished record
reads as its `finishedStatus` (`replacement` is its first successor), else `deployed`, `landed`,
`in-progress` or `requested` from its evidence and start.

A request item is `requested`. An open item is `blocked` when a linked request is `blocked` or
`waiting` (`blocker` is its reason, `owner` its required owner); an open store block takes precedence (its reason and the role
that can clear it). Otherwise `blocker` and `owner` are null. `waitingOnUser` is
true for `proposed` items and for items with a linked recorded question or imported request whose
question is `pending`.

### Output

Stdout is one JSON object, schema 2; field order is not significant. Schema 2 drops
`coordinator.protocol`, `coordinator.ledger` and each item's `protocol`; `requests` now come from
the store's imported requests, a closed one with state `closed`.

```text
schema        2
coordinator   {root, store: {status: available | absent | unavailable, reason?}}
filters       {scope, since, states, audit, verifySince}
repositories  [{name, kind, path, roles, status, reason, main, originMain,
                deployment: {channel: bus | release-tag | none,
                             status: available | absent | unavailable | not-applicable,
                             unreadable}}]
pendingQuestions  [{id, role, title, work, options, state, openedAt, closedAt, decision, reason, codex?}]
unread            [{id, from, to, wake}]
activeHolds       [{id, role, scope, source, reason, state, setAt, releasedAt, policy?}]
unmatchedRequests [{id, repository, owner, state, summary, work, closedAt, ...request fields}]
recentActivity    [{repository, id, at}]
recentCompletions [{repository, id, at}]
items         [{repository, id, title, status, replacement, blocked, blocker, owner,
                waitingOnUser, userOriginated, deliveryVerified: true | false | null,
                deliveryEvidence: deployed | source | assumed | null, latestEvidenceAt, completedAt,
                workFile: {path, status, approved, design, shipment: source | release | deployment | null,
                           supersedes: [ID], addedIn, commit,
                           committedAt} | null,
                requests: [{id, kind, state, owner, question, requiredOwner, reason,
                            updatedAt, userSource}],
                store: {repository, id, owner, state, parent, children, startedAt, readyAt,
                        finishedAt, finishedStatus, successors, block, evidence,
                        retained, updatedAt} | null,
                deliverySource: {landing: store | git | null, deployment: store | git | null},
                delivery: {landing: {sha, at, rule: recorded-merge | done-flip | id | title} | null,
                           onOrigin, deployed and heuristicDeployment:
                                               {sha, at, via: complete | deploy-event | last-deploy | release,
                                                tag, matched: landing | work-list} | null}}]
```

Items are ordered by repository name, then ID.

`--format markdown` prints pending questions, active holds and unmatched imports. With `--since`
it prints the recent activity and completions. Per repository, the headings are Done (`done`, `deployed`,
`declined`, `cancelled`, `superseded`), In progress (`in-progress`, `landed`), New (`requested`),
Outstanding (`approved`) and Waiting on the user (proposed items and pending questions, which take
precedence), each item once. An unverified done item carries the marker `(unverified)` after its
title.

The command exits 0, or 1 when the store is unavailable, a selected
repository lacks a registered role, a selected repository or a game's bus cannot be read,
or a bus event file is unreadable; the output is still
printed. A usage error, including an unknown `--scope` or `--state`, exits 2.
