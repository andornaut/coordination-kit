# Contract coverage

Every case under `cases/` runs against the built CLI in `dist/cli.js`, with
`COORDINATION_KIT_ROOT` naming the fixture's game-coordinator.

The cases drive store messages and wakes, wake-failure reports, the wake server's notifications,
Vibe hook sessions, the Pi extension and the entry points. Departures and the runner's own lines
are delivery-kit's contract cases. A case that would repeat a unit test is left to that test.

Decisions the cases assert:

- Wake recovery: wake-recovery runs a wake server for the recipient and forces failed Claude wakes with an unwritable wake file. Each send exits 0 with a failed wake, the role of the project at `.` collects one verified report from `coordination-kit/watchdog` through `msg inbox`, and `msg show ID` prints the message with its failed wake. The report streak and pull epochs are unit-tested in `src/store/messages/recovery.test.ts`.
- Store messages: store-messages runs keyed send, inbox --peek, inbox, show, close and history with the same output on the Claude and Codex adapters, the Claude recipient woken through its running wake server. Session, keyed and declared sends, `caller-unbound` and role renames are unit-tested in `src/commands/store/commands.test.ts`, `src/commands/store/session.test.ts` and `src/commands/rename.test.ts`.
- Wake server: claude-channel launches `wake serve`, which answers `initialize` as the `coordination-kit` server and emits a wake notification only after `notifications/initialized`, and which replaces itself with a newly installed CLI on the same connection. It reads the waiting senders in a child of that CLI, and with `--hold-in` it holds a wake until its parent changes directory. Notifications per seq and new conversations are unit-tested in `src/commands/harness/channel.test.ts`.
- Pi extension: pi-extension runs `extensions/pi.ts` against the built CLI with a stand-in for Pi. It records the frontend, sends a wake to an idle session and as a follow-up to a busy one, follows `/new` without a previous session file and leaves the session after a fork. Rebind orders and start announcements are unit-tested in `src/commands/harness/pi.test.ts`.
- Vibe sessions: vibe-session drives `session join ADDRESS --vibe-hook` and `session end ADDRESS` from a process titled as Vibe. A startup joins the role, a clear from the same process moves the session to the new conversation, and inactive, stale, child and duplicate evidence is refused.
- Help: entry runs `--help` and `help` with exit 0, no stderr and no writes, a closed output pipe is not an error, and an unknown command exits 2 with nothing on stdout and one error line and a hint, not the usage, on stderr. The help text is unit-tested in `src/cli.test.ts`.
- Interface: interface runs each command that `interface` of `--version --format json` covers and fails when a covered output field is missing. Other tests cover the fields with special set-up: `frontend` in pi-extension, `lost` in `src/commands/store/session.test.ts`, `staleServers` in `src/store/messages/wake.test.ts`, an `unavailable` store with its `reason` in `src/status/status.test.ts`, `harness extension` in `scripts/package-check.ts` and `wake serve` in claude-channel. The Pi Roam socket needs a Pi Roam server and has no test here.
- Root: the built CLI takes its root from `COORDINATION_KIT_ROOT`. The full precedence is unit-tested in `src/cli.test.ts`.

Durable writes (sync before rename, no leftover temporary file) are unit-tested in
`src/core/files/durable.test.ts`, not here. So are `session list` (`src/commands/sessionList.test.ts`),
`session check` (`src/commands/sessionCheck.test.ts`), `session join` and `session leave`
(`src/commands/store/session.test.ts`), and work items of projects sharing a checkout
(`src/work/liveProjects.test.ts`).
