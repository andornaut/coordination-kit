# Upgrading

## Upgrade to Coordination Kit 20.3.2

- **Brief root:** `briefRoot` names the directory that holds the brief files themselves, with no
  tree under it: set `"briefRoot": "docs/roles"` where 20.3.0 had `"briefRoot": "."`. 20.3.0's
  `<brief root>/docs/roles/` layout and its default of each app's own directory are gone. An app
  may set its own `briefRoot`, which overrides the top-level one for that app.
- **Declared roles only:** each role an app declares in `roles` needs `<brief root>/<role>.md`.
  [`check`](../reference/commands.md#check) reports one without a brief root as
  `brief-root-missing`, one whose file is missing as `brief-missing`, and one whose file is also an
  app's brief as `brief-name-conflict`, and exits 1. A single-role app needs no brief.
- **App briefs:** `<brief root>/<app id>.md` is an optional app brief for every role of the app.
  [`role list`](../reference/commands.md#role-list) adds `apps[].brief`; `roles[].brief` is now
  the declared role's own brief, null for the one role of an app without `roles`. A session's
  brief is the app brief followed by the role's own.
- **init:** with several roles, `init` sets `"briefRoot": "docs/roles"` and writes
  `docs/roles/<role>.md`; a single-role project gets neither. See
  [role briefs](../reference/configuration.md#role-briefs).
- **AI reviewers per harness:** a reviewer's `model` object may name `codex`, `claude` or both, and
  the reviewer runs only in reviews from a harness it names. A review whose harness no reviewer
  names refuses with `ai-review-no-reviewer` (exit 3) in `work ai-review` and `work ready`; an
  object naming neither is `config-invalid`. Results of reviewers with both models stay valid.
  The result adds `reviewers`, each reviewer that ran with its `harness` and `model`. See
  [reviewers per harness](ai-review.md#choose-reviewers-per-harness).
- **String reviewer models:** `"model": "NAME"` still runs with Codex from either harness and its
  results stay valid. [`check`](../reference/commands.md#check) lists it in `notes` as
  `config-deprecated`, and Coordination Kit 21 refuses it. Replace it with `{"codex": "NAME"}`,
  which runs only in Codex sessions, and add a `claude` model to keep the reviewer in Claude
  sessions.

## Upgrade to Coordination Kit 20.3

- **Proposal work files:** `work file` prints, and `work file --write` writes, a proposal's work
  file in the standard [work-file form](../reference/work-files.md#proposed-items), with front
  matter, Decisions and References, and `--write` adds the item's index row. `check` and
  `question link` accept it as written. The `--write` output adds `index`.
- **Ready:** `work ready` of a proposal accepts any valid work file for the item instead of the
  exact generated text. A file `check` reports on is `project-work-file-invalid`; a status other
  than `approved` or `done`, or another owner, is `project-work-file-mismatch`.
- **Existing generated files:** files written by earlier releases have no front matter. They stay
  readable: `status` lists them as before, a recorded candidate merges and verifies unchanged, and
  no file is rewritten. To record a new candidate for such a proposal, replace its work file with
  the output of `work file ID`, keep its Verification and Outcome, add the index row and commit.
- **One kind per item:** a proposal with a recorded candidate (`ready`, `merged` or `landed`)
  stays a proposal when its work file reaches `main`. Other proposals become work-file items
  there, as in 20.2 ([one kind per item](../design/work-protocol.md#one-kind-per-item)).
- **Wake failure reports:** the default role of the app at `.` receives them: its only role, or
  its `defaultRole`. Remove `coordinator` from `coordination-kit.json`. Coordination Kit 20 still
  accepts it, ignores its value and lists it in the `notes` of
  [`check`](../reference/commands.md#check) as `config-deprecated`; Coordination Kit 21 refuses
  it. A workspace or project without an app at `.` receives no reports. `rename` no longer edits
  `coordinator`. See [wake failure reports](../reference/configuration.md#wake-failure-reports).
- **Role briefs:** [`check`](../reference/commands.md#check) reports a role without its brief.
  Follow the [20.3.2 brief layout](#upgrade-to-coordination-kit-2032), which replaces 20.3.0's.
- **Merge settings:** move `integration.requiredChecks` to a top-level `requiredChecks`, and
  `integration.mergeMethod` to the PR review stage, `{"type": "pr", "mergeMethod": "squash"}`,
  then remove `integration`. Coordination Kit 20 still accepts `integration` and maps its values
  to the new keys; a value set in both places is `config-invalid`. `check` lists it in `notes` as
  `config-deprecated`, and Coordination Kit 21 refuses it. A ready candidate keeps its recorded
  merge policy when the values are unchanged. See
  [required checks](../reference/configuration.md#required-checks) and
  [review](../reference/configuration.md#review).
- **App names:** [`role list`](../reference/commands.md#role-list) reports each app's display
  `name` as `apps[].name`, defaulting to the app ID.

## Upgrade to Coordination Kit 20.2

- **Codex wake receipts:** a Codex wake removes its receipt (`wake/codex/<wake-id>.json`) and the
  receipt's `.lock` once its completion is stored. Remove the receipts and locks that earlier
  releases left in one pass: run `coordination-kit store prune`, check
  `wakeReceipts: {receipts, locks, kept}`, then run `store prune --apply --plan-sha256 SHA256`
  with the printed digest. `kept` counts wakes whose files stay: no stored completion, an
  `ambiguous` outcome or bytes that do not match the journal proof. `--retire-wake-receipt UUID`
  is deprecated, is a successful no-op when the receipt is already gone, and is removed in
  Coordination Kit 21.
- **Wake failures:** an adapter error raised before anything reaches the harness records the wake
  as `failed` with its cause, instead of a Codex `ambiguous` that kept later sends coalescing, and
  counts toward the [wake failure report](../reference/store.md#wake-failure-reports). A claim
  left without a completion for 10 minutes is recorded as `failed` (`wake-claim-abandoned`) at the
  role's next wake attempt, which wakes again.
- **Short names:** an app may set `short` in `coordination-kit.json` (still schema 2), a slug that
  defaults to the app ID. Two apps may not share one, and a `short` may not be another app's ID.
  [`role list`](../reference/commands.md#role-list) reports it as `apps[].short` and
  `roles[].short`. Readers that compare `role list` output exactly see the new field.
- **Work proposals:** `work propose` without `--owner` records the app's default role, its
  configured `defaultRole`, instead of refusing for an app with several roles.
- **Status branch:** `status` reads the configured `defaultBranch` and `remote` instead of `main`
  and `origin/main`. Its `main` and `originMain` fields keep their names.
- **Role worktrees:** every role works in `<app dir>/.worktrees/<role>`, and a single-role app's
  one role is named `default`, so it works in `<app dir>/.worktrees/default` while its address
  stays `APP`. See [role worktrees](../reference/configuration.md#role-worktrees).
  - The registry no longer stores a role's `worktree`. An entry that still has one is read and
    ignored, and the next registry write drops it. The 20.1 rule that `join` records the session's
    linked worktree is gone: a role's worktree no longer depends on where it first joined.
  - `role list` reports the derived `worktree` and `cwd` for every role. A single-role app's `cwd`
    is its worktree, no longer the registry's host root.
  - `role check` reports a role whose working directory does not exist as `worktree-missing`.
    Until it exists, `join` syncs skills into the app's directory and a wake looks there for a
    Codex conversation. Coordination Kit never creates a worktree; setup tools run
    `git worktree add`.
  - `default` is a reserved role name. Rename a role named `default` in an app with several roles
    with [`rename`](../reference/commands.md#rename) before upgrading.
  - `init` ignores every `.worktrees/` directory, including those of apps below the root. In an
    existing checkout, change a `/.worktrees/` line in `.gitignore` to `.worktrees/`, or rerun
    `init`, which does that.

### Move each role to its worktree

Move each role whose current directory differs from its derived worktree once, with its sessions
stopped. Run `role list ADDRESS` for the new `worktree`, then:

- Game roles in `<game>/.worktrees/<role>` already match; nothing moves.
- A kit role in `<kit>/.worktrees/coordinator` moves with
  `git -C <kit> worktree move .worktrees/coordinator .worktrees/default`.
- A role that worked in its app's checkout itself, such as a workspace coordinator at `.` or a
  standalone project's role, gets a worktree with
  `git -C <app dir> worktree add .worktrees/<role> -b <branch>`. Commit or stash its uncommitted
  work first and carry it over.

Then start the role's session in the new directory and run `join`, which syncs the managed skills
there. A harness that keys conversations by directory may not resume the old conversation from the
new path: start a new session there and take the role over with
[`join ADDRESS --replace`](../reference/commands.md#join).

## Upgrade to Coordination Kit 20

Coordination Kit 20 has one way of doing each thing: apps are the only unit of identity, every
role is addressed as `APP` or `APP/ROLE`, identity comes only from the session binding, and every
removed command and flag is a usage error with no alias. Stored events from earlier releases
replay unchanged, so the journal needs no migration.

### Before you upgrade

1. With the Coordination Kit 19 CLI, finish or cancel open handoffs, role renames and cutovers,
   store compaction reservations and prepared history resets. Coordination Kit 20 cannot finish
   them.
2. Stop every writer: role sessions, wake channels, runners and scheduled jobs. Take a backup of
   the state directory, and of the external state root if `.coordination-kit/work-protocol.json`
   names one.
3. Upgrade Coordination Kit, Delivery Kit and Workspace Kit together, as one qualified set, and
   update every script, skill, policy and launcher that names a removed command or flag.
4. Convert `coordination-kit.json` to schema 2, [move any external state root](#move-an-external-state-root)
   into the state directory, install the new CLI, then check the configuration with
   `coordination-kit role list` and `coordination-kit check` before resuming the writers.

### Convert the configuration

`coordination-kit.json` is [schema 2](../reference/configuration.md). Every app, kit, shared role
and the workspace itself is an entry of `apps`.

- Set `"schema": 2`.
- An app with roles lists role names, not role keys: `["art", "tech"]`, not
  `["game/art", "game/tech"]`, and names one of them as `defaultRole`, the role
  `msg send --to APP --default-role` and `join APP --default-role` use.
- Move each `kits.<id>` into `apps.<id>` with its `path`.
- Make each `sharedRoles` entry a single-role app with its `path`. The workspace coordinator is
  the app at `"."`.
- Remove `route.json`, which is no longer read. The default role of the app at `.` receives
  [wake failure reports](../reference/configuration.md#wake-failure-reports).
- Remove `kits`, `sharedRoles`, `compaction`, `timezone`, `wakeMinutes`, `appStateRoot` and
  `events`, and remove `provider`, `repository` and `hostname` from `integration`: the remote URL
  now names the forge and project. Schedules use the system time zone, and each kit keeps its own
  [state folder](../reference/configuration.md#kit-state).
- Remove the `coordination-kit.json` of every app other than the root itself, or remove that app
  from one of the configurations: an app belongs to
  [one root](../reference/configuration.md#one-root-per-app), and `check` reports
  `app-root-conflict` otherwise.
- A standalone `project` becomes one app at `"."`. Remove `"review": "off"`; an absent `review`
  disables review.
- App IDs and role names must be [slugs](../reference/configuration.md#apps-and-roles).
- Record each former app ID or role key that history still names, such as an app ID an earlier
  checkout rebind changed, in [renamed](../reference/configuration.md#renamed). Coordination
  Kit 20 reads former names only from `renamed`; history recorded under one then reads under the
  current name.
- Ignore `/.*-kit/` in `.gitignore` so every kit's state folder stays untracked.

The stored role keys do not change: a single-role app's key is its ID and an app role's key is
`APP/ROLE`, as before. A workspace whose registry keys already have that shape needs no registry
change.

#### Standalone projects

A project set up by `init` in Coordination Kit 18 or 19 has this configuration and the registry
role key `maintainer`:

```json
{ "schema": 1, "project": { "id": "ID", "roles": ["maintainer"] }, "review": "off" }
```

1. Replace the configuration with a single-role app at `.`:

   ```json
   { "schema": 2, "apps": { "ID": { "path": "." } } }
   ```

2. With every session of the project stopped, rename the key `maintainer` under `roles` in
   `.coordination-kit/registry.json` to the project ID, keeping its record. Rename
   `.coordination-kit/handoffs/maintainer/` to `.coordination-kit/handoffs/ID/` if it exists.
3. Update `tool-pins.json` to the Coordination Kit 20 archive and run
   `install --archives DIR` from the verified 20 release package; `tools install` is now
   [`install`](../reference/commands.md#install).
4. From the project's session, run `coordination-kit join` and confirm it prints the project ID as
   the role.

A project with several roles lists them as `roles` with a `defaultRole`, and its registry keys
become `ID/ROLE`.

A registry key the configuration no longer declares, such as an app ID after the app gained
`roles`, makes every command that reads the registry refuse with
`registry-role-unconfigured: KEY`. Rename that key in `.coordination-kit/registry.json` to the role
it now names, keeping its record, as in step 2; see
[apps and roles](../reference/configuration.md#apps-and-roles).

### Use one root

Every command reads `--root DIR`, else `COORDINATION_KIT_ROOT`, else the working directory.
`--repository-root`, `--coordinator-root` and the `DELIVERY_KIT_ROOT` fallback are removed. App
files come from each app's configured path, so work commands run from the workspace root take
`APP:WORK_ID`.

External installs are removed. `--external-root` and `init --external` with its `--remote` and
`--default-branch` are usage errors, and `COORDINATION_KIT_EXTERNAL_ROOT` is ignored. A project set
up with `init --external` sets up again with `init` in its primary checkout; nothing reads its
external directory.

### Move an external state root

Coordination Kit 20 keeps every record in the state directory `.coordination-kit/`. A root whose
`.coordination-kit/work-protocol.json` names a `stateRoot` kept its wake, channel, artifact and
review files there; while that pointer exists, every command that reads the state refuses with
`external-state-root`. With every writer stopped:

1. Move these entries from the external state root into `.coordination-kit/`, keeping their names
   and contents. Stop if an entry of the same name already exists there.

   | Entry                                  | Holds                                                         |
   | -------------------------------------- | ------------------------------------------------------------- |
   | `wake/`                                | Wake files (`wake/roles/`) and Codex receipts (`wake/codex/`) |
   | `channel/`                             | Channel status files (`channel/roles/`)                       |
   | `artifacts/`                           | Files that evidence cites as `artifact:...`                   |
   | `review-deliver/`                      | Earlier releases' review receipts, read by `store prune`      |
   | `checkout-rebind-ID.json`              | The intent of an earlier checkout rebind                      |
   | `coordination.db`, `coordination.db-*` | The pre-journal store and its sidecars, never opened          |

   Move any other Coordination Kit records the root holds, such as an `archive/` or `transport/`
   left by an earlier release, the same way: Coordination Kit 20 does not read them. Leave
   entries other tools or roles own, such as scratch directories, for their owners.

2. Delete `.coordination-kit/work-protocol.json`.
3. Run `coordination-kit store rebuild`. It verifies the journal against the authority receipt
   and, for a checkout moved by an earlier rebind, the moved intent; see
   [location](../reference/store.md#location).

Other kits that read wake or channel files through the pointer read them from the state
directory, which `storeRoot(layout)` returns.

### Read one exit status rule

Every command now follows the [exit status rule](../reference/commands.md#output-and-exit-status):
0 success, 1 problems reported or an unexpected or transient failure, 2 usage, and 3 a refusal
printed as exactly one stderr line, `{"error":CODE}`. Refusals that exited 1 with
`coordination-kit: CODE` now exit 3 with the JSON line; a refusal's reason moves into its `reason`
field. `check` with findings, `role check` with a failing role, `work ai-review` with findings or
`needs-decision`, `work verify` with required checks that have not passed (from 20.2.0, in place
of `work-checks-unverified`) and `work sync` with conflicts exit 1 after their stdout report with
nothing on stderr; `check` no longer prints its findings on stderr. An invalid
`coordination-kit.json` or registry refuses with `config-invalid` or `registry-invalid`, listing
its problems in `reason`, and a missing registry with `registry-missing`. A Git failure reading an
app's checkout is the transient `app-git-failed`. Callers that treated any nonzero exit as failure
need no change. Callers that retried on exit 1 now retry only failures that print on stderr.

### Identify callers by session

The caller is the session's registry binding. A plain shell is the operator,
`coordination-kit/operator`, which may write and act on any record; writes are attributed to the
actual caller, never to a record's owner. `--role` as an actor, `--native-id`, `--worker`,
actor-only `--owner` and the Codex worker lineage proof are removed. A session that no role is
bound to is refused with `caller-unbound`. A Claude subagent runs in its parent's session and acts
as its parent's role; a Codex child thread acts as its nearest spawn ancestor bound on Codex, read
from the Codex rollout files. Both `CLAUDE_CODE_SESSION_ID` and `CODEX_THREAD_ID` set is
`caller-ambiguous`. `join`, `msg inbox`, `msg peek`, `question open`, `handoff ready` without an
address and `wake channel` refuse a plain shell with `session-required`.

Selectors are positional addresses: `status ADDRESS`, `question list ADDRESS`,
`hold list ADDRESS`, `msg history ADDRESS`, `role list ADDRESS...` and
`handoff open HARNESS [ADDRESS...]`. `--app`, `--kit`, `--workspace` and selector `--role` are
removed.

### Addresses and holds

- `APP` is every role of the app and `APP/ROLE` one role; see
  [addresses](../reference/commands.md#addresses). There is no `APP/*` and no `all`.
- `msg send --to` and `join` take one role: `APP/ROLE`, `APP` of a single-role app, or
  `APP --default-role` for the app's `defaultRole`. `APP` alone of an app with several roles is
  refused with `role-ambiguous`, which replaces `role-required`.
- Where one role is required (`--owner`, a work file's `owner`, `msg send --from`), name it as
  `APP/ROLE`; `APP` names the role of a single-role app only. A work item of an app with several
  roles needs an explicit `owner` unless its `design` area names a role.
- `hold set [ID] TARGET` is the one way to set a hold: `APP/ROLE` holds a role, `APP` every role
  of the app (including roles added later), and `APP:WORK_ID` a work item. A role or app hold
  withholds wakes. A hold that covers an item refuses its `work start` (`work-held`), and a
  pending question that names it in `--depends-on` its start, ready and verify
  (`work-question-pending`), for proposed and work-file items alike. `hold release` prints
  `wakes: [{role, status}]` for the roles it held.
- `work cancel` and `work replace-dependency` of a proposed item accept its owner or the operator
  (`not-owner`), as every other work write does. The operator is not refused for the owner's role
  or app hold.
- Historical holds replay: an `app:` hold or `app:` policy hold is an app hold; a `role:` policy
  hold is a role hold owned by that role; a policy hold on a work item holds that item. A hold
  whose target no longer exists holds nothing and stays in `hold list` until released. See
  [holds](../reference/store.md#holds).

The store's reports come from `coordination-kit/watchdog`, which replaces the
`coordination-store` sender. No app may declare or bind `coordination-kit/operator` or
`coordination-kit/watchdog`.

### Rename commands

| Coordination Kit 19                                            | Coordination Kit 20                                    |
| -------------------------------------------------------------- | ------------------------------------------------------ |
| `session start`, `project register`                            | `join [ADDRESS]`                                       |
| `skills install`, `skills sync`                                | Removed; `join` syncs the managed skills               |
| `tools install`                                                | `install`                                              |
| `harness ready`, `harness doctor`                              | `role check [ADDRESS...]`                              |
| `harness select`                                               | Removed; `join` and `handoff complete` set the harness |
| `claude channel [--conversation UUID]`                         | `wake channel`                                         |
| `handoff open --role R --to H`                                 | `handoff open H [ADDRESS...]`                          |
| `handoff state ID prepared\|sent`                              | `handoff send ID`                                      |
| `handoff state ID completed`, `handoff active`                 | `handoff complete ID`                                  |
| `handoff state ID cancelled`                                   | `handoff cancel ID`                                    |
| `msg send [UUID] --intent ...`                                 | `msg send --to ADDRESS [--from ADDRESS] [--key KEY]`   |
| `msg done`                                                     | `msg close`                                            |
| `msg status ID`, `msg inbox --peek`                            | `msg peek ID`, `msg peek`                              |
| `msg retain`                                                   | Removed                                                |
| `question project`                                             | `question link`                                        |
| `decision list`                                                | `question list` (with each decision), `graph why`      |
| `hold set ID --work\|--role\|--app`                            | `hold set [ID] TARGET`                                 |
| `hold policy-set`, `hold policy-release`                       | Removed; `hold set [ID] TARGET`                        |
| `task propose\|start\|merge\|verify\|show\|replace-dependency` | `work` with the same verb                              |
| `task ready`, `task review`, `task work-file`                  | `work ready`, `work ai-review`, `work file`            |
| `task open-review`, `task link-review --number N`              | `work pr`, `work pr --number N`                        |
| `task close`                                                   | `work cancel`                                          |
| `task list`, `task find`, `work find`, `work report`           | `work list [TEXT]`                                     |
| `task approve`                                                 | Removed; `work start` approves a proposed item         |
| `work evidence ID --stage S --sha SHA`                         | `work commit ID SHA --stage S`                         |
| `work finish`                                                  | `work verify`                                          |
| `work review`                                                  | `work ai-review`                                       |
| `work check`, `docs audit`, `docs compact`                     | `check [APP]`                                          |
| `work migrate`                                                 | Removed                                                |
| `graph [--work ID]`, `graph why --decision ID`                 | `graph show [WORK]`, `graph why DECISION`              |
| `store history prune`                                          | `store prune`                                          |
| `store compaction ...`, `store history reset ...`              | Removed; `store prune` shrinks the store               |
| `store import`, `store export`, `store retire`                 | Removed                                                |
| `request close`                                                | Removed                                                |
| `role rename`                                                  | `rename FROM TO`                                       |
| `artifact track\|close\|list`                                  | Removed                                                |
| `events ingest`, `review deliver`, `review show`               | Removed                                                |

Other removed flags: every `--approval`; `--json` and `--format` except `status --format`;
`status --verify-since`; `init --provider` and `--repository`; `--include-body`; and
`--expected-revision`. JSON is the default output. Refusal codes of removed commands are gone, and
`work-not-approved` is now `work-not-open`.

### Messages

- A message is open from `msg send` until its recipient runs `msg close` (handled or superseded)
  or `msg transfer`. Retention is removed; track a wait in the work item, question or hold it
  depends on. Historical `msg.retained` events replay as open `delivered` messages.
- `msg inbox` prints every open message with its body and depends only on the open set; `--all`
  adds closed ones. `msg peek` lists the same messages without recording anything, and
  `msg peek ID` adds the wake diagnostics `msg status` printed. Message reads have no access
  control.
- New wake notices say `coordination-kit msg inbox`, with no `--role`, recorded as text format
  `action-v3`. Codex items claimed with `action-v1` or `action-v2` keep their text.
- A failed wake leaves nothing outstanding, as a guarded one does, so the next send attempts one
  new wake; earlier failed wakes replay the same way. Three failed or guarded wakes without an
  inbox read send one [wake failure report](../reference/messages.md#wake-notices) to the
  default role of the app at `.`. Wakes withheld by the recipient's own pending question, a hold on the
  role or its app, or a wake pause do not count, including earlier ones on replay. Update filters
  that matched `coordination-store` or `delivery-kit` for these reports.

### Delivery Kit

Delivery Kit 15 is the matching release.

- **Messages:** the runner sends without a session as its own address:

  ```sh
  coordination-kit --root "$root" msg send --from delivery-kit --to APP[/ROLE] \
    --key KEY --body-file FILE
  ```

  Send to one game role as `--to APP/ROLE`, or to its default role as
  `--to APP --default-role` (for a single-role app, its only role); `--to APP` alone of a game
  with several roles is `role-ambiguous`. The key makes a retry the same message: the first write
  wins and a retry exits 0 with `duplicate: true`. Retry only on exit 1; exit 3 is a refusal
  printed as `{"error":CODE}` on stderr, and exit 2 a usage error. See
  [send a message](../reference/messages.md#send-a-message). `--from` need not name a configured
  or registered role: in a root that does not configure `delivery-kit`, such as a standalone
  project after `init`, the message is stored from the declared sender `delivery-kit`. An address
  of a configured app must name one of its roles, and the reserved `coordination-kit` identities
  are refused with `sender-invalid`.

- **State folder:** keep Delivery Kit's state in its own folder `.delivery-kit/` beside
  `delivery-kit.json` at the [root](../reference/registry.md#role-list) that `role list` reports,
  such as `.delivery-kit/apps/<id>/bus/`; see [kit state](../reference/configuration.md#kit-state).
  Move each runner bus from `var/apps/<id>/bus/` (or `.coordination-kit/apps/<id>/bus/`) there
  with its runner stopped. Coordination Kit reports no per-app state folder and creates, reads or
  moves nothing in it.
- **Deployment evidence:** Coordination Kit no longer reads runner state or events. Record each
  deployment with `work commit APP:WORK_ID SHA --stage deployed`, or `--stage published` for a
  release, so [status](../reference/commands.md#status) and `work verify` can read it. Work that
  landed before the upgrade needs no record; see [work history](#work-history).
- **Build APIs:** see [libraries](../reference/libraries.md). Removed exports include
  `resolveCaller`, `DELIVERY_KIT_ACTOR`, `DELIVERY_KIT_ROLE`, `COORDINATOR_ROLE`, `ingestEvents`
  and the event log helpers, `rearmWake`, `reportsRecipient`, `storeSessionStart`,
  `storeHandoffState`, `storeDone`, `storeRetain`, `storeStatus`, the policy hold functions,
  `selectHarness`, `gameLayout`, `UnknownGame`, `validateWorkspaceConfig`, `ID_PATTERN`,
  `ROLE_KEY_PATTERN`, `loadReportsConfig` and `appReportRoles`. Use `identifyCaller`,
  `identifySession`, `isOperator` and `OPERATOR_ACTOR` from `./build/store`, and `validateConfig`,
  `parseAddress`, `resolveTargets`, `resolveTargetList`, `resolveRecipient`, `resolveSingleRole`
  and `SLUG_PATTERN` from `./build/registry`. `AppLayout` no longer has `stateDir` or `busDir`,
  `Layout` no longer has `externalRoot`, and `WorkspaceConfig` no longer has `appStateRoot`.
  `storeRoot(layout)` is the state directory.

### Work history

The first write of Coordination Kit 20 to a store records the
[upgrade marker](../reference/store.md#upgrade-marker), ahead of that write's own events. Nothing
needs to be run or configured for it.

- **Deployments:** an item with a declared `deployment` or `release` shipment that landed (its
  recorded merge) or closed as done (its work file set to `done` on `main`, or its recorded
  finish) before the marker counts as delivered: `status` reports `deliveryVerified: true` with
  `deliverySource.deployment: "history"`, and `work verify` needs no recorded deployment. Its
  deployment was recorded where Coordination Kit no longer reads. Work that lands after the marker
  needs `work commit APP:WORK_ID SHA --stage deployed`, or `--stage published` for a release.
  Until Coordination Kit 20 writes the store, all of its history counts; a store Coordination Kit
  20 created has none.
- **Proposed items without an app:** before Coordination Kit 20 only a standalone project proposed
  items in its store, and the proposals record no app. They belong to the app at `"."` that the
  marker records, read through `renamed`, whatever the configuration later becomes; before the
  marker, to the current app at `"."`. A marker that found no single app there leaves them without
  an app.
- **`chat` review candidates:** review approvals are no longer recorded, so a candidate readied
  under the removed `chat` review needs none. `work merge` refuses it with
  `project-review-policy-changed`; run `work ready` again with the same head and
  `--refresh-policy` to record it under the current review policy, then merge. `work verify`
  closes one that already landed, provided the candidate recorded its merge target.
- **Proposals with a work file:** from 20.2.0, a proposal in any state, cancelled included, whose
  work file with front matter is on `main` is a work-file item, so `work commit` and `work verify`
  close it through the file
  ([one kind per item](../design/work-protocol.md#one-kind-per-item)). Its proposal events stay;
  nothing needs to be run. `work propose` refuses such an ID with `work-file-exists`.

### Workspace Kit

- Read role facts with [`role list [ADDRESS...]`](../reference/commands.md#role-list) and pending
  questions with `question list`, instead of reading `registry.json` or internal modules.
- Check a role's binding, conversation and Codex control socket with
  [`role check ADDRESS`](../reference/commands.md#role-check), which exits 0 when all pass and
  otherwise prints its report and exits 1.
- Pause and resume workspace wakes with `wake pause` and `wake resume`, and read the state with
  `wake status`.
- The Claude session's MCP configuration runs `wake channel` with no `--conversation`: the channel
  takes its identity from the session. The server identifies itself as `coordination-kit`, not
  `delivery-kit-channel`; Claude Code labels the channel by its MCP configuration key. See the
  [channel example](https://github.com/andornaut/coordination-kit/blob/main/examples/claude-channel.mcp.json).
- Ownership follows what a fact needs: anything that needs a conversation ID belongs to
  Coordination Kit (`join`, `role list`, `role check`, handoffs); anything that needs a process or
  pane belongs to Workspace Kit.

### Sessions, handoffs and skills

- A new role's session runs `join APP/ROLE`, `join APP --default-role` for the app's default role,
  or `join APP` for a single-role app; the first bind creates the registry, and the role's harness
  is the harness it first joins from. A role bound to another conversation is taken over by a Claude `/clear` successor, by
  `join ADDRESS --replace` from a new session on the same harness once the old session has ended,
  or through a handoff to the other harness. Replace a closed session with `join --replace`
  instead of editing `registry.json`.
- A handoff is `open`, then `ready` from each source session, `send`, `join` from each target
  session, then `complete` or `cancel`. `handoff open H` without an address covers every role not
  on `H`, and `APP` covers every role of the app; the `all` keyword and `APP/*` are removed.
  `handoff ready` takes no handoff ID: a role is in at most one open handoff. When a source
  session has ended, another session or the operator runs `handoff ready ADDRESS` for it.
- `join` installs and updates every managed skill (`agent-cleanup`, `coordination-lifecycle`,
  `coordination-session`, `coordination-status` and `coordination-work-review`) on a new binding
  and whenever the installed version differs from the last sync. Remove local copies of
  `agent-cleanup` and `coordination-work-review` that differ from the release, or the sync
  reports a conflict and changes nothing.
- The `coordination-handoff` and `coordination-recovery` skills are removed;
  `coordination-session` covers handoffs and recovery. `join` stops managing them and leaves
  existing copies in place, so delete their `.claude/skills/` and `.agents/skills/` directories.

### Renames

[`rename FROM TO`](../reference/commands.md#rename) renames an app or one role of an app in the
configuration and registry and records the former name in
[renamed](../reference/configuration.md#renamed), so history reads under the new name. Use it
instead of editing `registry.json`. An app inside a larger checkout syncs its work journal on
`coordination-kit-work-APP`, so after its rename `work sync` publishes to the new app's branch.

### Resume

Resume the writers on the new pins. Check `role check`, `status` and `check`, run `msg peek` in
each role's session (a plain shell is refused with `session-required`), and confirm the next wake reaches each role through its channel or Codex queue.

## Filesystem authority

If a command returns `file-authority-legacy-state`, the workspace needs file authority before the
current CLI can open it. Use the verified 7.13.0 CLI and its authority migration procedure to
qualify and activate the journal from a restore. Preserve the original database and sidecars.
