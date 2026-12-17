# Session operations

Run Workspace Kit from the workspace root or pass `--root DIR`.
`check` is read-only. It prints one report and exits nonzero if it finds
issues. The report covers session slots, installed kit versions, peer ranges,
and delivery lane scope. Use Delivery Kit status for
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
for the selected roles' apps. Pass `--role ROLE` to limit the scope and
`--harness claude|codex` to require the specified effective harness. Codex uses
the control socket that `coordination-kit role list` reports.

Use `workspace-kit resume --role ROLE` for an individual session.
If a resumed frontend becomes
visible after the startup check, verify the exact live binding before dispatching
its brief.

```sh
npx --no-install workspace-kit brief --dispatch --role ROLE --root .
```

The Coordination Kit send receipt supplies `senderVerification`, message
state, and wake outcome. Workspace Kit reads role bindings and effective
harnesses with `coordination-kit role list`; see the
[Coordination Kit interface](../reference/workspace-configuration.md#coordination-kit-interface).

## Stop and restart a workspace

Use `workspace-kit stop --root .` before a reboot or to stop coordinated
activity. The wake pause uses `coordination-kit wakes pause` from the
[supported peer range](../reference/workspace-configuration.md#compatibility),
which wake publishers and Claude channels of the same workspace observe.

`stop` pauses automatic wakes and asks Delivery Kit to drain and stop each
workspace-managed runner. It requests a normal exit from each verified
frontend on the role's effective harness. A verified exit is reported as
stopped. Registered IDs, queued input, recorded questions, and delivery
controls are preserved. Known pending prompts stay open: frontends of roles
with a question in `coordination-kit question list --state pending`, and panes
that show a prompt. If an exit fails, check the reported pane and conversation
in its client, then retry.

A verified full `workspace-kit start --root .` resumes automatic wakes.
Selected-role starts and failed starts keep the wake pause in place.
