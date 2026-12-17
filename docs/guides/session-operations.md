# Session operations

Run Workspace Kit from the workspace root or pass `--root DIR`.
`check` is read-only. It prints one report and exits nonzero if it finds
issues. The report covers session slots, installed kit versions, peer ranges,
the configured adapter, and delivery lane scope. Use Delivery Kit status for
runner lock, idle, and drain state, attested package provenance, and known CI
and deployment outcomes for the last push.

| Command           | When `--role` is omitted                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `check`           | Inspect all registered roles, including unbound slots. Use explicit roles with `--harness` or `--held`.                 |
| `start`           | Select all registered roles and their workspace-managed runners. A supplied `--harness` must match every selected role. |
| `brief`, `resume` | Require at least one explicit role.                                                                                     |
| `stop`            | Operates on the whole workspace.                                                                                        |

## Start and recover sessions

Use `workspace-kit start` to resume registered roles and start missing runners
for the selected app owners. Pass `--role ROLE` to limit the scope and
`--harness claude|codex` to require the specified registry harness. Codex uses
the configured control socket.

Use `workspace-kit resume --role ROLE` for an individual session.
If a resumed frontend becomes
visible after the startup check, verify the exact live binding before dispatching
its brief.

```sh
npx --no-install workspace-kit brief --dispatch --role ROLE --root .
```

The Coordination Kit send receipt supplies `senderVerification`, message
state, and wake outcome. Use the
[registry reference](https://github.com/andornaut/coordination-kit/blob/v18.0.0/docs/reference/registry.md)
for role bindings and effective harnesses.

## Stop and restart a workspace

Use `workspace-kit stop --root .` before a reboot or to stop coordinated
activity. The wake pause uses Coordination Kit within the
[supported peer range](../reference/workspace-configuration.md#compatibility).
Use it on the workspace, wake publishers, and Claude channels, with the same
workspace state directory. See the [Coordination Kit wake pause](https://github.com/andornaut/coordination-kit/blob/v18.0.0/docs/reference/store.md#workspace-wake-pause).

`stop` pauses automatic wakes and asks Delivery Kit to drain and stop each
workspace-managed runner. It requests a normal exit from each verified
frontend on the role's effective harness. A verified exit is reported as
stopped. Registered IDs, queued input, recorded questions, and delivery
controls are preserved. Known pending prompts stay open. If an exit fails,
check the reported pane and conversation in its client, then retry.

A verified full `workspace-kit start --root .` resumes automatic wakes.
Selected-role starts and failed starts keep the wake pause in place.
