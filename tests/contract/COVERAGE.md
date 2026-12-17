# Contract coverage

Every case under `cases/` runs against the built CLI in `dist/cli.js`, with
`COORDINATION_KIT_ROOT` naming the fixture's game-coordinator.

The cases drive store messages and wakes, wake-failure reports, the Claude channel's wake
notifications, handoffs, readiness probes, the entry points and work items of apps sharing a
checkout. Departures and the runner's own lines are delivery-kit's contract cases.

Decisions the cases assert:

- Wake recovery: wake-recovery forces failed Claude wakes with an unwritable wake file and reads the single report per pull epoch to the role of the app at `.`, from the verified `coordination-kit/watchdog` sender, back through `inbox`. It checks that `msg peek` lists the same bodies as `msg inbox` without recording delivery, that repeated inbox reads print the same open bodies, and that any caller reads one message by ID, with its wake diagnostics, with `msg peek ID`.
- Store messages: store-messages runs keyed send, peek, inbox, close and history with the same output on the Claude and Codex adapters. A session send to an app address and a plain-shell `--from delivery-kit --key K` send, whose retry is a duplicate, reach one inbox. A session that binds no role is refused with exit 3 and one `{"error":"caller-unbound"}` line. After `rename` of a role, its session collects the messages sent to the former name under the new one, and the former address is refused with exit 3. `--to APP --default-role` reaches the only role of a single-role app and the configured default of a multi-role app, as `join APP --default-role` does; a bare multi-role `--to APP` is refused `role-ambiguous` and `--default-role` with `APP/ROLE` exits 2. In a single-app root after `init`, `--from delivery-kit`, which is neither configured nor registered there, stores a declared message for `--to APP --default-role` that the recipient's `msg peek` lists, and its keyed retry is a duplicate.
- Wake channel: claude-channel launches `wake channel` from the coordinator role's Claude session, which identifies itself as the `coordination-kit` server, and follows that role across a rebind.
- Role list: mixed-harness reads each app as `{app, path}` with no per-app state folder and the top-level `stateDir` as `<root>/.coordination-kit`, with no `timezone`. A removed `appStateRoot` is refused with exit 3 `config-invalid` naming `.delivery-kit/`, and creates no `var/`.
- Role worktrees: mixed-harness joins a newly configured role whose linked worktree `<app dir>/.worktrees/<role>` exists, syncs its skills there, stores no worktree in the registry, and `role list` reports that worktree and a single-role app's `.worktrees/default`.
- Handoff: mixed-harness opens a handoff for two apps, readies each role, sends and completes it, and checks that only the selected roles change harness while other roles and delivery state stay unchanged.
- Role check: mixed-harness probes each role on its own harness without changing the registry. A role whose derived worktree is missing fails with `worktree-missing`. A failing `role check` exits 1 with its report and nothing on stderr, an unknown address is refused with exit 3 and one `{"error":"unknown-address"}` line, and usage errors exit 2.
- Root: `--root`, then `COORDINATION_KIT_ROOT`, then the working directory. `--coordinator-root` is a usage error and `DELIVERY_KIT_ROOT` is ignored.
- Work: two apps in one checkout list, start and show their own work files, a bare ID resolves to the app at the working directory, each app syncs its own journal branch, and `check` reports both apps.

Durable writes (sync before rename, no leftover temporary file) are unit-tested in
`src/core/files/durable.test.ts`, not here.
