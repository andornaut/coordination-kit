# Session operations

Run Workspace Kit from the workspace root, set `COORDINATION_KIT_ROOT`, or
pass `--root DIR`. `--root` takes precedence over the variable, and the
variable over the current directory.

Every command prints one JSON report with `schema: 1` on stdout. Only `--help`
and `--version` print text. Usage errors and failures print
`workspace-kit: MESSAGE` on stderr.

| Exit | Meaning                                                                                                                                                                                                                            |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success. `status` always exits 0 after printing its report, and `brief` does unless `--send` reports a brief as `not-sent` or `unavailable`.                                                                                       |
| 1    | `check` lists problems, `start` or `stop` blocks an entry, `start` lists problems, `brief --send` reports a brief as `not-sent` or `unavailable`, or a command failed.                                                             |
| 2    | Usage error.                                                                                                                                                                                                                       |
| 3    | Refusal: `workspace-kit.json` is missing (`{"error": "config-missing", "path": PATH}` on stderr) or an `ADDRESS` is unknown (`{"error": "unknown-address", "address": ADDRESS}`), the shape Coordination Kit and Delivery Kit use. |

| Command  | Report                                                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`  | `ok`, `revision`, `kits`, `coordination.check`, `delivery` (`managed` and `check`) and `problems`                                                              |
| `status` | `revision`, `verification`, `codexControlSocket`, `roleCheck`, `wakes`, `coordination`, `delivery` (`managed`, `runner` and `apps`), `sessions` and `problems` |
| `brief`  | `revision`, `verification`, `codexControlSocket`, `sessions` with each brief, and `problems`                                                                   |
| `start`  | `sessions`, `runner`, `wakes` (`paused`, `resumed` and any `reason`) and `problems`                                                                            |
| `stop`   | `sessions`, `runner` and `wakes`                                                                                                                               |

`verification` in the `status` and `brief` reports is a fixed note: the native
project, pending questions, quota, HOLD and Remote Control connection need the
caller's own native verification. In both reports, each `sessions` entry
includes the role's working directory, `cwd`.

`check` covers configuration and inspects no process, pane or conversation. It validates
`workspace-kit.json` with its
[tmux names](../reference/workspace-configuration.md#workspace-kit-settings),
checks that Coordination Kit, Delivery Kit and Workspace Kit are installed and readable at the
workspace root and inside the peer ranges, that no two selected roles share a
[session name](../reference/workspace-configuration.md#session-names) in one
tmux session, that each selected role's working directory exists, and that each
`delivery.notify` entry is a registered address. It then runs
`coordination-kit check`, `coordination-kit status` for each selected role's
[stale wake channel](getting-started.md#change-the-package-set) and, unless
`delivery.managed` is `false`, `delivery-kit check --root ROOT`. An
unavailable Coordination Kit store adds the problem
`coordination-kit status unavailable: REASON`.

`status` covers runtime only and changes nothing. It reports each selected
session's tmux pane, frontend and conversation,
`coordination-kit role check`, the workspace wake pause, each role's pending
questions, active holds and unread messages from `coordination-kit status`
([Coordination counts](../reference/workspace-configuration.md#coordination-counts)),
and `delivery-kit status --root ROOT` for the runner with each delivery app's
last outcome. When the Delivery Kit status call fails, `delivery.runner` is
`{"status": "unavailable", "reason": REASON}` and `problems` adds
`delivery-kit status unavailable: REASON`. A live frontend without its
[remote configuration](../reference/workspace-configuration.md#remote-configuration)
adds a problem, as does a [stale wake channel](getting-started.md#change-the-package-set).
`status ADDRESS... --harness claude|codex` reports the selected sessions as
they would launch on that harness, which handoff preparation uses to inspect
the target. A role without a conversation on its harness is reported as
`unbound`. An unscoped `start` skips it and `stop` leaves it alone. Use
Delivery Kit status for runner lock and idle state, attested package
provenance, and known CI and deployment outcomes for the last push.

Pass addresses as positional `ADDRESS` arguments, as
`coordination-kit role list` prints them: `APP` selects all of the app's
roles and `APP/ROLE` selects one role. `workspace-kit --help` lists the
commands, `workspace-kit COMMAND --help` lists each command's options, and
`workspace-kit --version` prints the package version and exits 0.
`workspace-kit --version --json` prints `{"schema": 1, "version", "distSha256"}`,
where `distSha256` is the SHA-256 of the running CLI file, like
`coordination-kit --version --json`.

| Command               | Without `ADDRESS`                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `check [ADDRESS...]`  | Check the session name and working directory of every registered role. With `ADDRESS`, only those roles'. |
| `status [ADDRESS...]` | Report every registered role, including unbound ones.                                                     |
| `start [ADDRESS...]`  | Select every registered role and the workspace-managed runner, and resume wakes after a verified start.   |
| `brief ADDRESS...`    | Not allowed.                                                                                              |
| `stop [ADDRESS...]`   | Pause wakes, stop the managed runner and exit every session. With `ADDRESS`, exit only those sessions.    |

## Start and recover sessions

Use `workspace-kit start` to launch registered sessions. Without addresses
it also starts the workspace's Delivery Kit runner when the workspace manages
it and it is missing. Live sessions are kept, and one whose frontend lacks its
[remote configuration](../reference/workspace-configuration.md#remote-configuration)
is reported as blocked. A missing or
exited session is launched in its
[working directory](../reference/workspace-configuration.md#working-directories),
in its tmux window named after the role's
[session name](../reference/workspace-configuration.md#session-names), with
`claude --resume` or `codex resume`, and receives its startup brief. Pass addresses to limit the
scope, for example `workspace-kit start ADDRESS` for one session, and
`--harness claude|codex` to require the registered harness. Codex uses the
control socket that `coordination-kit role list` reports.

A session missing from an existing tmux session gets a new window at its
alphabetical place by window name: before the first window, in index order,
whose name sorts after it, or after the last window. `start` never moves,
renumbers or restarts existing windows, so an unsorted session stays as it is
apart from the new window.

Before each launch, `start` runs `coordination-kit role check ADDRESS` and
reports a role that fails it, or whose working directory is missing, as blocked
without launching it. `brief --send`
applies the same guard, reports the brief as `not-sent` and exits 1. It also
exits 1 when the send fails and reports the orientation as `unavailable`, since
its outcome is then unverified. Any other problem in its report, such as
another selected role's missing working directory, stops every send; see
[Startup briefs](../reference/workspace-configuration.md#startup-briefs).

After launching Claude sessions, `start` watches each launched pane for up to
60 seconds for Claude's development-channels warning ("Loading development
channels"). When the warning names exactly the `coordination-kit` server and
has the local-development option selected, `start` sends Enter to confirm it.
This is the only prompt Workspace Kit answers. The role is reported as blocked
when the pane shows a directory-trust prompt or any other prompt, when the pane
is unavailable, when no warning appears within 60 seconds, or when the warning
is still shown at the timeout.

After each Codex launch, and for each live Codex session it keeps, `start`
sets the thread name to the session name through the Codex control socket; see
[Codex thread names](../reference/workspace-configuration.md#codex-thread-names).
A failure is reported in the role's `nameStatus` and in `problems`, and never
blocks the launch.

`--held` prepares a held handoff target: it skips the role check, sends no
brief, leaves the runner alone, leaves wakes paused and writes a brief that
preserves the handoff hold. `brief --held` writes the same brief. With
`--held`, `--harness` may name the other harness to prepare a handoff
target. `--new` creates a Claude conversation with its registered ID, and
`--handoff-marker TEXT` records the original handoff marker on the pane.

### Prepare a handoff target

Coordination Kit 20 registers a handoff target only when `coordination-kit join
ADDRESS` runs inside the target session. Prepare a Claude target in this order:

1. `coordination-kit handoff open TARGET ADDRESS`, then `coordination-kit handoff ready`.
2. `workspace-kit start ADDRESS --harness claude --held --new`. A role with no
   Claude conversation gets a fresh one, launched with `--session-id`. The start
   report shows it as `conversation` with `registered: false`, and the held brief
   tells the session to first run the installed Coordination Kit CLI as
   `node 'CLI' --root 'ROOT' join ADDRESS`, where `CLI` is the `bin` entry of
   the Coordination Kit installed at the workspace root
   (`node_modules/@andornaut/coordination-kit/dist/cli.js`), and keep the
   handoff hold.
3. `coordination-kit handoff send ID`. The target session runs `join ADDRESS`.
4. `coordination-kit handoff complete ID`.

Workspace Kit cannot create a Codex thread. For a Codex target with no
registered conversation, `start` reports the role as blocked with the command
to run: launch Codex in the role's tmux window and run
`node 'CLI' --root 'ROOT' join ADDRESS` there. Without
both `--held` and `--new`, `start` reports a role with no conversation on
the target harness as blocked.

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
activity. `workspace-kit stop ADDRESS` exits only the selected sessions, with
the same pending-prompt guard, and leaves wakes and the runner alone; its
report has `runner` and `wakes` set to `null`. The wake pause uses `coordination-kit wake pause` from the
[supported peer range](../reference/workspace-configuration.md#compatibility),
which wake publishers and Claude channels of the same workspace observe.

`stop` pauses automatic wakes and, when the workspace manages it, asks
Delivery Kit to stop the runner once every app is idle. It requests a normal exit from each verified
frontend on the role's effective harness. A verified exit is reported as
stopped. Registered IDs, queued input, recorded questions, and delivery
controls are preserved. Known pending prompts stay open: frontends of roles
with a question in `coordination-kit question list --state pending`, and panes
that show a prompt. If an exit fails, check the reported pane and conversation
in its client, then retry.

A verified full `workspace-kit start --root .` resumes automatic wakes.
Selected-role starts and failed starts keep the wake pause in place.
