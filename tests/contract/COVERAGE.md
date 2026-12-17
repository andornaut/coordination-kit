# Contract coverage

Every case under `cases/` runs against the built CLI in `dist/cli.js`, with
`COORDINATION_KIT_ROOT` naming the fixture's game-coordinator.

The cases drive store messages and wakes, wake-failure reports, the Claude channel's wake
notifications, readiness probes and the entry points. Departures and the runner's own lines are
delivery-kit's contract cases.

Decisions the cases assert:

- Wake recovery: wake-recovery forces failed Claude wakes with an unwritable wake file and reads the configured coordinator's single report per pull epoch, from the verified `coordination-store` sender, back through `inbox`. It checks that `msg peek` lists the same bodies as `msg inbox` without recording delivery, that repeated inbox reads print the same open bodies, and that any caller reads one message by ID with `msg peek ID`.
- Store messages: store-messages runs send, inbox, peek, done, status and history with the same output on the Claude and Codex adapters.
- Usage errors exit 2; an unavailable read exits 1.
- Coordinator root: `--root`, then `COORDINATION_KIT_ROOT`, then `DELIVERY_KIT_ROOT`.

fsync calls themselves are not observable from outside the process without syscall tracing. The durable-write cases assert the observable half of the durable primitive: replacement by rename (a new inode) and no leftover temporary files.
