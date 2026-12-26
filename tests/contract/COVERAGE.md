# Contract coverage

The end-to-end cases under `cases/` drive the built CLI in `dist/cli.js`, with
`COORDINATION_KIT_ROOT` naming the fixture's game-coordinator. Focused Pi Roam module tests identified
below also load real source files with external Pi Roam peers stubbed; they are not host or socket
integration tests.

The cases drive store messages and wakes, wake-failure reports, the wake server's notifications,
Vibe hook sessions, the Pi extension and the entry points. Departures and the runner's own lines
are delivery-kit's contract cases. A case that would repeat a unit test is left to that test.

Decisions the cases assert:

- Wake recovery: wake-recovery runs a wake server for the recipient and forces failed Claude wakes with an unwritable wake file. Each send exits 0 with a failed wake, the role of the project at `.` collects one verified report from `coordination-kit/watchdog` through `msg list`, and `msg show ID` prints the message with its failed wake. The report streak and pull epochs are unit-tested in `src/store/messages/recovery.test.ts`.
- Store messages: store-messages runs keyed send, list --peek, list, show, close and history with the same output on the Claude and Codex adapters, the Claude recipient woken through its running wake server. Session, keyed and declared sends, `caller-unbound` and role renames are unit-tested in `src/commands/store/commands.test.ts`, `src/commands/store/session.test.ts` and `src/commands/rename.test.ts`.
- Wake server: claude-channel launches `wake serve`, which answers `initialize` as the `coordination-kit` server and emits a wake notification only after `notifications/initialized`, and which replaces itself with a newly installed CLI on the same connection. It reads the waiting senders in a child of that CLI, and with `--hold-in` it holds a wake until its parent changes directory. Notifications per seq and new conversations are unit-tested in `src/commands/harness/channel.test.ts`.
- Pi extension: pi-extension runs `extensions/pi.ts` against the built CLI with a stand-in for Pi. It records the frontend, sends a wake to an idle session and as a follow-up to a busy one, follows `/new` without a previous session file and leaves the session after a fork. Rebind orders and start announcements are unit-tested in `src/commands/harness/pi.test.ts`.
- Pi Roam focused modules: `tests/contract/cases/pi-extension.test.ts` loads the real `socket.ts` request
  framer, `relay.ts` root selection and child environment, and the `Pi Roam socket operation matrix` with Pi Roam
  peers stubbed. The operation matrix executes copied real `socket.ts`, `currentWatch.ts`, `contract.ts` and
  `plugin.ts` modules with root and host peers stubbed. `tests/contract/cases/pi-roam-worker.test.ts`
  (`Pi Roam worker root authority`) loads the real `worker.ts`, `currentWatch.ts`, `contract.ts`, `plugin.ts`
  and `root.ts` with host peers stubbed. Coverage includes request-size boundaries, confirmed `workspaceRoot`
  root selection, model and thinking checks, per-session failure isolation and failure-report deduplication,
  ambient root and caller scrubbing, socket operations and worker bash confirmation. Pending readback mismatches,
  direct retained AgentKind failures, second-watch metadata refusals, isolated root-list validation and independent
  inherited Workspace.info fields are also covered. These focused tests are not host, Unix socket or worker integration tests and are not evidence for
  real-host behaviour.
- Vibe sessions: vibe-session drives `session join ADDRESS --vibe-hook` and `session end ADDRESS` from a process titled as Vibe. A startup joins the role, a clear from the same process moves the session to the new conversation, and inactive, stale, child and duplicate evidence is refused.
- Help: entry runs `--help` and `help` with exit 0, no stderr and no writes, a closed output pipe is not an error, and an unknown command exits 2 with nothing on stdout and one error line and a hint, not the usage, on stderr. The help text is unit-tested in `src/cli.test.ts`.
- Interface: interface runs the commands that `interface` of `--version --format json` covers, and fails when a covered output field or exit status changes.
- Root: the built CLI takes its root from `COORDINATION_KIT_ROOT`. The full precedence is unit-tested in `src/cli.test.ts`.

## Pi Roam verification boundary

The full isolated gate, its test count and its unchanged before-and-after Git status and dirty-file fingerprints are
recorded in `docs/work/ck-0295.md`. The Pi Roam evidence is static inspection and stubbed module tests, not real
Pi Roam host, Unix socket or worker verification. Valid metadata is required for worker bash, wake relay and socket
create/enable. Older kits, older plugins and existing sessions without valid metadata are refused by the approved
design. Stubbed cases cover metadata refusals; no real runtime coverage of those refusals is claimed.

The stubbed operation matrix and worker suite pass, but the real host operation matrix remains unclaimed:
`readCoordinationRoot` returning valid metadata or throwing,
never undefined; metadata-required create, exact `deferred: true`, registry join and socket enable using present
metadata and AgentKind state across the AgentKind states and idempotence; absent, false, malformed and unknown
reply refusal before join without unknown-op reclassification; empty, filtered-empty, failed, loading and
stale-unknown list outcomes; duplicate-name refusal for both live and archived sessions before Project or Session
creation, including the archived same-name recreation block until permanent removal; same-root and cross-root
moves; existing-project root/machine checks with project-owned folders, new-project request `projectFolder` use,
and independent created-session folder resolution to authoritative `workspaceRoot`; worker bash export after
metadata confirmation and matching, non-null AgentKind and SessionSettings models; wake relay delivery after
independent confirmation of a matching, non-null worker-reported model; best-effort archive only for ordinary
pre-join failure; no archive after deferred or uncertain join; no automatic enable for later unknown sessions; manual
post-join recovery; external-writer check-and-make races despite serialized socket create/enable calls;
best-effort cooperative deadline and connection-abort cancellation; and the accepted restore residual and
subsequent refusal behaviour below. Real host coverage may be claimed only after that matrix runs against a
real host, Unix socket and worker.

The stubbed rows are labelled and assert behaviour beyond framing. AgentKind member rows pair `model`/`enable`,
`location`/`move` and `main`/`move`, across `failed`, `retired` and `closed` listener outcomes, reference-state
`failed` and `ended` outcomes, and mid-read changes. `Workspace.info` rows cover `list` and `archive` across
`failed`, `reference-failed`, `retired`, `closed`, `ended` and `changed` outcomes. Its labelled malformed rows are
`missing value`, `null value`, `array value`, `scalar value`, `missing fields`, `inherited fields`,
`inherited parent with own present and name`, `inherited name with own present and parent`, `missing parent`,
`missing name`, `wrong present type`, `wrong parent type`, `array parent`, `empty parent`, `wrong name type`,
`array name` and `non-present live info`, asserted on the `list` only and `archive` initial and parent reads with
clear errors and no mutation.

The real socket `create` path also has stubbed coverage for an offered `PROVIDER/MODEL`: explicit `thinking` is
written to pending metadata, and omitted `thinking` inherits the project preset's thinking. The created
`SessionWorkspace` still starts with `model: null`. This is source-module coverage with stubbed host peers, not
real-host model negotiation.

The worker suite's labelled settings rows assert exact causes and watch cleanup without a `ToolResult`:
`undefined` gives `Coordination Kit session settings are not confirmed`; `null` gives
`Coordination Kit session settings are unavailable`; `known:false` gives
`Coordination Kit session ended before its settings were confirmed`; and `ended:true` gives
`Coordination Kit session has ended`. Other rows cover enabled and pending model-authority catch-up, mismatches,
metadata changes, caller cancellation and ambient caller replacement, including `PI_SESSION_FILE`.

The socket operation deadline cases advance fake time exactly 60,000 ms and require
`socket operation timed out after 60000 ms`. Late losing AgentKind member and `Workspace.info` opens are released
and their watches stopped; a model open that never arrives has no handle to stop. The worker pending-metadata
acquisition case separately requires `CurrentWatchTimeoutError` with `timeoutMs: 60_000` and
`phase: "watch acquisition"`, then stops its late open without unhandled rejections. These are stubbed timing
assertions, not real-host deadline verification. No unread legacy-fixture variation remains in these suites, and no
behaviour is claimed for that variation.

The restore portion of that matrix is accepted behaviour but remains runtime-unverified.
`enabledRoot` metadata preflight still refuses pending, missing or malformed metadata before mutation. After
that preflight, automated socket restore may mutate before AgentKind liveness is verified. This accepted
residual risk is not a zero-mutation or atomic restore guarantee. If AgentKind discovery or post-restore
verification fails or ends, the original cause is returned with guidance for manual permanent removal,
registry cleanup and recreation. No automatic re-archive occurs. Subsequent `list` and launch operations
refuse an invalid restored session rather than reporting it healthy. A valid enabled restore succeeds.
Manual Pi Roam restoration is likewise not atomic with verification. Stubbed cases cover preflight,
post-restore mutation, failure, subsequent refusal and valid restore; real host behaviour remains unverified.

Shared current-watch work in `extensions/pi-roam/currentWatch.ts` and the canonical-folder fixes are implemented
and covered by the passing stubbed module tests. Native watch timing, real host reference identity and
external-writer races remain unverified.

Root and duplicate checks are separate from Project or Session creation. External Pi Roam writers can race the
check-and-make sequence even though socket create/enable calls are serialized. The guards do not eliminate that
race, and creation remains non-atomic. Both live and archived sessions count as duplicates; an archived session
blocks same-name recreation until permanent removal. Archive is not permanent deletion, and this block is
distinct from best-effort pre-join cleanup. Operation deadlines and connection abort are best-effort cooperative
cancellation. Arbitrary non-cooperative active work can still commit after its caller leaves, and a
non-cooperative predecessor can leave the queue blocked. They do not provide complete cancellation. Static and
stubbed tests do not verify these residuals on a real host, establish race freedom or prove queue progress.

Visible ThingsList rows remain caller-filtered and cannot prove that no hidden second root exists. Static
and stubbed tests do not provide complete uniqueness, a complete fix for the original hazard, or a trusted
unfiltered existence proof.

Durable writes (sync before rename, no leftover temporary file) are unit-tested in
`src/core/files/durable.test.ts`, not here. So are `session list` (`src/commands/sessionList.test.ts`),
`session join` and `session remove`
(`src/commands/store/session.test.ts`), and work items of projects sharing a checkout
(`src/work/liveProjects.test.ts`).
