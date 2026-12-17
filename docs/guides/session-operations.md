# Session operations

Run Workspace Kit from the workspace root or pass `--root DIR`.

Every command prints one JSON report on stdout. Only `--help` prints text.
Usage errors and failures print `workspace-kit: MESSAGE` on stderr and exit 2
for a usage error and 1 otherwise. `check` exits 1 when its report lists
issues, and `start` and `stop` exit 1 when an entry is blocked.

| Command | Report                                                                                     |
| ------- | ------------------------------------------------------------------------------------------ |
| `check` | `revision`, `codexControlSocket`, `roleCheck`, `kits`, `delivery`, `sessions` and `issues` |
| `brief` | `revision`, `codexControlSocket`, `sessions` with each brief, and `issues`                 |
| `start` | `sessions`, `runner` and `wakes` (`paused`, `resumed` and any `reason`)                    |
| `stop`  | `sessions`, `runner` and `wakes`                                                           |

`check` is read-only and exits 1 if it finds issues. The report combines `coordination-kit role check`, which checks
bindings, conversations and the Codex socket, with sessions, panes and
processes, installed kit versions, peer ranges, `delivery-kit check`, and
the runner's status with each delivery app's last outcome. A role without a conversation on its harness is reported
as `unbound`. An unscoped `start` skips it and `stop` leaves it alone. Use Delivery Kit status for
runner lock, idle, and drain state, attested package provenance, and known CI
and deployment outcomes for the last push.

Pass addresses as positional `ADDRESS` arguments, as
`coordination-kit role list` prints them: `APP` selects all of the app's
roles and `APP/ROLE` selects one role. `workspace-kit --help` lists the
commands, and `workspace-kit COMMAND --help` lists each command's options.

| Command              | Without `ADDRESS`                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `check [ADDRESS...]` | Inspect every registered role, including unbound ones. `--harness` and `--no-brief` need explicit addresses. |
| `start [ADDRESS...]` | Select every registered role and the workspace-managed runner, and resume wakes after a verified start.      |
| `brief ADDRESS...`   | Not allowed.                                                                                                 |
| `stop`               | Takes no address and operates on the whole workspace.                                                        |

## Start and recover sessions

Use `workspace-kit start` to launch registered sessions. Without addresses
it also starts the workspace's Delivery Kit runner when the workspace manages
it and it is missing. Live sessions are kept. A missing or
exited session is launched in its tmux window, with `claude --resume` or
`codex resume`, and receives its startup brief. Pass addresses to limit the
scope, for example `workspace-kit start ADDRESS` for one session, and
`--harness claude|codex` to require the registered harness. Codex uses the
control socket that `coordination-kit role list` reports.

Before each launch, `start` runs `coordination-kit role check ADDRESS` and
reports a role that fails it as blocked without launching it. `brief --send`
applies the same guard.

`--no-brief` prepares held sessions: it skips the role check, sends no brief,
leaves the runner alone, leaves wakes paused and writes a brief that preserves the
handoff hold. With
`--no-brief`, `--harness` may name the other harness to prepare a handoff
target. `--new` creates a Claude conversation with its registered ID, and
`--handoff-marker TEXT` records the original handoff marker on the pane.

If a launched frontend becomes visible after the startup check, verify the
exact live binding before sending its brief.

```sh
npx --no-install workspace-kit brief --send ADDRESS --root .
```

The Coordination Kit send receipt supplies `senderVerification`, message
state, and wake outcome. Workspace Kit reads role bindings and effective
harnesses with `coordination-kit role list`; see the
[Coordination Kit interface](../reference/workspace-configuration.md#coordination-kit-interface).

## Stop and restart a workspace

Use `workspace-kit stop --root .` before a reboot or to stop coordinated
activity. The wake pause uses `coordination-kit wake pause` from the
[supported peer range](../reference/workspace-configuration.md#compatibility),
which wake publishers and Claude channels of the same workspace observe.

`stop` pauses automatic wakes and, when the workspace manages it, asks
Delivery Kit to drain and stop the runner. It requests a normal exit from each verified
frontend on the role's effective harness. A verified exit is reported as
stopped. Registered IDs, queued input, recorded questions, and delivery
controls are preserved. Known pending prompts stay open: frontends of roles
with a question in `coordination-kit question list --state pending`, and panes
that show a prompt. If an exit fails, check the reported pane and conversation
in its client, then retry.

A verified full `workspace-kit start --root .` resumes automatic wakes.
Selected-role starts and failed starts keep the wake pause in place.
