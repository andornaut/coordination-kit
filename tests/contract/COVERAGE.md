# Contract coverage

Every case under `cases/` runs against the built CLI in `dist/cli.js`, with
`COORDINATION_KIT_ROOT` naming the fixture's game-coordinator.

The cases drive store messages and wakes, wake-failure reports, the Claude channel's wake
notifications, handoffs, readiness probes, the entry points and work items of apps sharing a
checkout. Departures and the runner's own lines are delivery-kit's contract cases. A case that
would repeat a unit test is left to that test.

Decisions the cases assert:

- Wake recovery: wake-recovery forces failed Claude wakes with an unwritable wake file. Each send exits 0 with a failed wake, the role of the app at `.` collects one verified report from `coordination-kit/watchdog` through `msg inbox`, and `msg show ID` prints the message with its failed wake. The report streak and pull epochs are unit-tested in `src/store/messages/recovery.test.ts`.
- Store messages: store-messages runs keyed send, inbox --peek, inbox, show, close and history with the same output on the Claude and Codex adapters. In a single-app root after `init`, `--from delivery-kit`, which is neither configured nor registered there, stores a declared message for `--to APP --default-role` that the recipient's `msg inbox --peek` lists, and its keyed retry is a duplicate. Session and keyed sends, `caller-unbound`, `--default-role` and role renames are unit-tested in `src/commands/store/commands.test.ts`, `src/commands/store/session.test.ts` and `src/commands/rename.test.ts`.
- Wake channel: claude-channel launches `wake serve`, which answers `initialize` as the `coordination-kit` server and emits a wake notification only after `notifications/initialized`, and which replaces itself with a newly installed CLI on the same connection. Notifications per seq and rebinds are unit-tested in `src/commands/harness/channel.test.ts`.
- Handoff: mixed-harness opens a handoff for two apps, readies each role, sends and completes it, and checks that only the selected roles change harness while other roles and delivery state stay unchanged.
- Role check: mixed-harness probes each role on its own harness without changing the registry. A failing `role check` exits 1 with its report and nothing on stderr. Refusals and usage errors are unit-tested in `src/cli.test.ts`, and the per-role facts in `src/commands/roleCheck.test.ts`.
- Help: entry runs `--help` and `help` with exit 0, no stderr and no writes, a closed output pipe is not an error, and an unknown command exits 2 with nothing on stdout and one error line and a hint, not the usage, on stderr. The help text is unit-tested in `src/cli.test.ts`.
- Root: the built CLI takes its root from `COORDINATION_KIT_ROOT`. The full precedence is unit-tested in `src/cli.test.ts`.
- Work: two apps in one checkout list, start and show their own work files, and a bare ID resolves to the app at the working directory. Journal branches and `check` per app are unit-tested in `src/commands/workJournal.test.ts` and `src/workfiles/check.test.ts`.

Durable writes (sync before rename, no leftover temporary file) are unit-tested in
`src/core/files/durable.test.ts`, not here. So are `role list` (`src/commands/roleList.test.ts`)
and the skill sync and `cwd` of a joined role (`src/commands/store/session.test.ts`).
