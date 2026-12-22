# Commands

## Usage

```text
workspace-kit COMMAND [ADDRESS...] [options]
workspace-kit help [COMMAND]
workspace-kit COMMAND --help
workspace-kit --help
workspace-kit --version [--json]
```

| Command                                                                       | Does                                                          | Without `ADDRESS`                                                                                                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`check [ADDRESS...]`](#check)                                                | Checks the configuration and kit installs                     | Checks the session name and working directory of every registered role. With `ADDRESS`, only those roles'.                                                                   |
| [`status [ADDRESS...]`](#status)                                              | Reports sessions, role checks, wakes and the runner           | Reports every registered role, including unbound ones, or with `--handoff ID` the handoff's roles.                                                                           |
| [`pick [ADDRESS...]`](#pick)                                                  | Switches to a verified existing tmux pane                     | Lists every registered role.                                                                                                                                                 |
| [`instructions ADDRESS...`](#instructions)                                    | Writes, and with `--send` sends, startup instructions         | A usage error. `--handoff ID` selects the handoff's roles.                                                                                                                   |
| [`start ADDRESS...\|--all`](#start)                                           | Launches sessions                                             | A usage error. `--all` selects every registered role and the workspace-managed runner, and resumes wakes after a verified start. `--handoff ID` selects the handoff's roles. |
| [`handoff-open --harness HARNESS ADDRESS...`](#handoff-open)                  | Opens an explicitly scoped target pull                        | A usage error.                                                                                                                                                               |
| [`project-check --project ID ADDRESS...`](#project-check-and-project-assign)  | Checks selected Codex sessions' native project membership     | A usage error.                                                                                                                                                               |
| [`project-assign --project ID ADDRESS...`](#project-check-and-project-assign) | Assigns selected Codex sessions to an existing native project | A usage error.                                                                                                                                                               |
| [`rebind --pane %ID`](#rebind)                                                | Reconciles a managed Codex thread change                      | Requires the exact tmux pane ID.                                                                                                                                             |
| [`regroup ADDRESS...\|--all`](#regroup)                                       | Corrects the group of live sessions in their native app       | A usage error. `--all` selects every registered role.                                                                                                                        |
| [`stop ADDRESS...\|--all`](#stop)                                             | Exits sessions                                                | A usage error. `--all` pauses wakes, stops the managed runner and exits every session.                                                                                       |
| [`help [COMMAND]`](#help)                                                     | Prints help                                                   | Prints the top-level help.                                                                                                                                                   |

`workspace-kit --help` lists the commands and `workspace-kit COMMAND --help`
lists each command's options. An unknown command or option is a usage error.

### Root

Run Workspace Kit from the workspace root, set `COORDINATION_KIT_ROOT`, or
pass `--root DIR`. `--root` takes precedence over the variable, and the
variable over the current directory. Every command reads
[`workspace-kit.json`](configuration.md) at the root.

### Addresses

Pass addresses as positional `ADDRESS` arguments, as
`coordination-kit role list` prints them: `APP` selects all of the app's
roles and `APP/ROLE` selects one role. See Coordination Kit's
[addresses](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#addresses).

### Options

| Option              | Commands                          | Meaning                                                                                                                                                                                               |
| ------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--root DIR`        | All                               | The workspace root; see [Root](#root).                                                                                                                                                                |
| `--format json`     | All                               | The output format. JSON is the only format, so it changes nothing. Any other value is a usage error.                                                                                                  |
| `-h`, `--help`      | All                               | Show the command's help, or the top-level help without a command.                                                                                                                                     |
| `--all`             | `start`, `regroup`, `stop`        | Select every registered role instead of `ADDRESS`.                                                                                                                                                    |
| `--handoff ID`      | `status`, `instructions`, `start` | Select the target sessions of a Coordination Kit handoff; see [Handoff targets](#handoff-targets).                                                                                                    |
| `--when-idle`       | `regroup`                         | Wait up to 10 minutes until each session is idle, then regroup it.                                                                                                                                    |
| `--project ID`      | `project-check`, `project-assign` | The existing native Codex project UUID.                                                                                                                                                               |
| `--harness HARNESS` | `handoff-open`                    | Target harness: claude, codex or mistral.                                                                                                                                                             |
| `--send`            | `instructions`                    | Send the startup instructions after verifying the exact live session. Not with `--handoff`.                                                                                                           |
| `--new`             | `start`                           | Create each Claude or Vibe conversation with its registered ID instead of resuming it. With `--handoff`, each Claude or Vibe target gets a fresh ID instead; see [Handoff targets](#handoff-targets). |

`--root`, `--format`, `--help` and `--version` are global: they may come
before or after the command, anywhere before `--`.
`workspace-kit --root DIR status` and `workspace-kit status --root DIR` are
the same. Each other option belongs to the commands listed above.
`--version` takes only `--json`.

### Handoff-open

```text
workspace-kit handoff-open --harness HARNESS ADDRESS... [--root DIR]
```

Internal workflow command for a target pull authorized by the operator.
The handoff skill expands the requested scope to exact roles.
The command requires an explicit target and scope, resolves addresses using
the installed Coordination Kit, opens the handoff through Workspace Kit's
operator context and prints the Coordination Kit receipt unchanged.
Existing open handoffs conflict with a new open; read the existing handoff
before retrying. The command never selects implicit scope.

### Handoff targets

`--handoff ID` selects the target sessions of the Coordination Kit handoff
`ID`, which Workspace Kit reads with `coordination-kit handoff show ID`. The
sessions are on the handoff's target harness. Without `ADDRESS`, the command
selects every role of the handoff. Each `ADDRESS` must name only roles of the
handoff.

A target of a `preparing` or `sent` handoff is held. `start --handoff` skips
the role check, leaves the runner and wakes alone and records the handoff ID
on each launched pane as `@session-handoff-marker`. The startup instructions
that `start --handoff` and `instructions --handoff` write tell the session to
keep the handoff hold. A newly launched target receives one handoff
prompt with the handoff ID, role and instructions path: as its native initial
prompt, or for a Claude target that launches in the workspace root, after it
[reaches its checkout](../design/architecture.md#claude-launch-directory).
`initialPrompt: "requested"` in its start result reports that the delivery was
requested, not that it happened; the target must still join and
verify the recorded conversation. A Claude target that launches in its checkout
because settings disable hooks reports `launchReason`. The held target receives no inbox orientation.
A live target is preserved without another prompt. `status --handoff` and
`instructions --handoff` do not invoke the target.

A Claude target that an interrupted start left outside its checkout is
[finished](../design/architecture.md#session-groups) by `start --handoff ID`
without `--new`, even before it joins. Its `action` is `moved`, and
`handoffPrompt` says what its launch hook did with the handoff prompt:
`collected`, `not-collected`, which is also the problem
`handoff-prompt-not-delivered`, or `none` when no prompt was waiting.

`start --handoff ID --new` gives every Claude target a fresh conversation ID,
whether or not the role has a registered Claude conversation. It launches the
session with `claude --session-id NEW` and reports the role with
`conversation` and its observed `registered` state. Its handoff prompt tells the
session to run `role join ADDRESS`, which registers the new conversation
before the handoff is sent.
A Mistral target (`vibe`) also receives a fresh UUID with `--session-id NEW`;
its configured native `session_start` hook joins the role.
`status --handoff` verifies the hook-reported native ID, process start time and
checkout against the exact target pane.
Workspace Kit cannot create a Codex thread: `--new` reports a Codex target
with no registered conversation as blocked with the command to run, and any
other Codex target as blocked with `--new creates only Claude and Mistral conversations`.

For a completed Codex handoff, `start --handoff ID [ADDRESS...]` requires
a recorded accepted target conversation
for each role. Each selected target must still match its effective Codex
binding. The command keeps an exact live frontend with the configured
remote socket and launch mode, or exits an exact incompatible frontend
through the same guards as `stop` and resumes the accepted conversation in
its named window. Missing or exited targets are launched normally. A pending
prompt, ambiguous frontend or unexpected tmux window blocks relaunch.
The command leaves the runner and wakes alone. Invoke it from outside the
selected target panes at an idle boundary; see
[Prepare a handoff target](../guides/operations.md#prepare-a-handoff-target).
Use `status ADDRESS...` after completion.

The handoff commands refuse with exit 3:

| Refusal                                                                                   | When                                                                                                                 |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `{"error": "handoff-closed", "handoff": ID, "state": STATE, "reason": TEXT}`              | The handoff is cancelled, or completed except for `start --handoff ID` without `--new` on a completed Codex handoff. |
| `{"error": "handoff-target-unverified", "handoff": ID}`                                   | A completed Codex handoff lacks exact accepted target conversation IDs.                                              |
| `{"error": "address-not-in-handoff", "address": ADDRESS, "handoff": ID}`                  | An `ADDRESS` names a role outside the handoff.                                                                       |
| `{"error": CODE, "handoff": ID}`, with Coordination Kit's code, such as `handoff-missing` | Coordination Kit refuses `handoff show ID`.                                                                          |

### Output and exit status

Commands that report results print one JSON report on stdout, with `schema: 3` for
`instructions`, `schema: 1` for `project-check`, `project-assign` and Coordination Kit's `handoff-open` receipt, and `schema: 2` for the others. `pick`, `help`, `--help` and
`--version` print text. A usage error prints two lines on stderr, the message
and a hint, and never the full usage:

```text
workspace-kit: Unknown option --bogus for start
Hint: run workspace-kit start --help
```

The hint names the command when one is known, else it is
`Hint: run workspace-kit --help`. A failure prints `workspace-kit: MESSAGE`
on stderr, and a refusal prints one JSON line on stderr.

| Exit | Meaning                                                                                                                                                                                                                                                                                                    |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success. `status` always exits 0 after printing its report, even with `complete: false`, and `instructions` does unless `--send` reports an orientation as `not-sent` or `unavailable`.                                                                                                                    |
| 1    | `check`, `start`, `regroup` or `stop` lists [problems](#problems), `instructions --send` reports an orientation as `not-sent` or `unavailable`, a `project-check` reports a membership mismatch, or a command failed.                                                                                      |
| 2    | Usage error.                                                                                                                                                                                                                                                                                               |
| 3    | Refusal: `workspace-kit.json` is missing (`{"error": "config-missing", "path": PATH}` on stderr), an `ADDRESS` is unknown (`{"error": "unknown-address", "address": ADDRESS}`) or a `--handoff` cannot be prepared ([Handoff targets](#handoff-targets)), the shape Coordination Kit and Delivery Kit use. |

| Command                           | Report                                                                                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                           | `ok`, `revision`, `kits`, `coordination.check`, `delivery` (`managed` and `check`), `problems` and `warnings`                                                                          |
| `status`                          | `complete`, `revision`, `verification`, `codexControlSocket`, `roleCheck`, `wakes`, `coordination`, `delivery` (`managed`, `runner` and `apps`), `sessions`, `problems` and `warnings` |
| `instructions`                    | `revision`, `verification`, `codexControlSocket`, `sessions` with each role's `instructions` (`path` and `hash`) and, with `--send`, its `orientation`, `problems` and `warnings`      |
| `start`                           | `sessions`, `runner`, `wakes` (`paused`, `resumed` and any `reason`), `skillSync`, `problems` and `warnings`                                                                           |
| `project-check`, `project-assign` | `revision`, `project`, `threads`, `ok`                                                                                                                                                 |
| `regroup`                         | `sessions` (`role`, `harness`, `action`, `reason`, `group` and any `orientation`), `problems` and `warnings`                                                                           |
| `stop`                            | `sessions`, `runner`, `wakes`, `problems` and `warnings`                                                                                                                               |

`verification` in the `status` and `instructions` reports is a fixed note:
the native project, pending questions, quota, HOLD and Remote Control
connection need separate verification. For Codex project membership, use
[`project-check`](#project-check-and-project-assign). In both reports, each `sessions` entry
includes the role's working directory, `cwd`, the directory a Claude session
launches in when it differs, `launchCwd`, its tmux window, `name`, its
[session title](../design/architecture.md#session-names), `title`: the Claude
`--name` or the Codex thread name, and its harness's
[launch mode](configuration.md#launch-modes), `mode`. While
[`harnesses.claude.remoteControl`](configuration.md#harnesses) is `true`, each Claude session
carries `remoteControl: true` and its Remote Control title,
`remoteControlTitle`, which is its title. Codex sessions carry neither.

### Problems

`problems` and `warnings` are lists of `{code, message, subject, path, line}`
objects. `code` is stable, `message` is for people, and `subject` is the role
address or app the entry concerns, absent when it concerns none. `path` and
`line` appear only on entries from Coordination Kit or Delivery Kit that give
them:

```json
{
  "code": "working-directory-missing",
  "message": "example/tech: working directory missing: /workspace/tech",
  "subject": "example/tech"
}
```

`check` lists the problems and warnings of
[`coordination-kit check`](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#check),
and `status` those of
[`coordination-kit role check`](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#role-check),
as Coordination Kit reports them, with Coordination Kit's codes. `check` also
lists the [problems](https://github.com/andornaut/delivery-kit/blob/main/docs/reference/commands.md#problems)
and warnings of `delivery-kit check`, with Delivery Kit's codes, absolute
paths and, for an app's entry, the app ID as `subject`. The table lists
Workspace Kit's own codes.

| Code                             | Commands                                   | Meaning                                                                                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings-invalid`               | `check`                                    | `workspace-kit.json` is invalid.                                                                                                                                                                                                                                           |
| `role-list-unavailable`          | `check`                                    | `coordination-kit role list` failed.                                                                                                                                                                                                                                       |
| `kit-missing`                    | `check`                                    | A kit is not installed at the workspace root.                                                                                                                                                                                                                              |
| `kit-unreadable`                 | `check`                                    | A kit's installed `package.json` cannot be read.                                                                                                                                                                                                                           |
| `kit-peer-range`                 | `check`                                    | An installed kit is outside its peer range.                                                                                                                                                                                                                                |
| `session-name-collision`         | `check`                                    | Two selected roles use one tmux window. The subject is the second role.                                                                                                                                                                                                    |
| `notify-address-unknown`         | `check`                                    | A `delivery.notify` entry is neither a role address nor an app.                                                                                                                                                                                                            |
| `coordination-check-failed`      | `check`                                    | `coordination-kit check` did not run.                                                                                                                                                                                                                                      |
| `delivery-check-failed`          | `check`                                    | `delivery-kit check` did not run.                                                                                                                                                                                                                                          |
| `working-directory-missing`      | `check`, `status`, `instructions`          | A selected role's working directory is missing.                                                                                                                                                                                                                            |
| `checkout-path-unsupported`      | `check`, `status`, `instructions`, `start` | `/cd` cannot safely name the checkout. Its path must have at most 200 characters, only letters, digits, `.`, `_`, `+`, `-` and `/`.                                                                                                                                        |
| `checkout-settings-invalid`      | `check`, `status`, `instructions`, `start` | A user or checkout Claude settings file that a [launch from the root](../design/architecture.md#claude-launch-directory) needs is unreadable or invalid, or has an unsupported `SessionStart` hook or `autoMemoryDirectory`. The message names the file, not its contents. |
| `remote-control-origin-rejected` | `check`, `status`                          | Claude Remote Control is on, a selected Claude role launches in the workspace root, and the root's `origin` URL has a path segment named `.git`, which Remote Control refuses.                                                                                             |
| `remote-configuration-mismatch`  | `status`, `instructions`                   | A live frontend lacks its [remote configuration](configuration.md#remote-configuration).                                                                                                                                                                                   |
| `mode-mismatch`                  | `status`, `instructions`                   | A live frontend does not run in its [launch mode](configuration.md#launch-mode-match).                                                                                                                                                                                     |
| `wake-channel-invalid`           | `status`, `instructions`                   | A role's wake channel cannot be built for its conversation.                                                                                                                                                                                                                |
| `tmux-unavailable`               | `status`                                   | tmux inspection failed, so each selected session is blocked.                                                                                                                                                                                                               |
| `session-blocked`                | `status`, `instructions`, `start`, `stop`  | A session is blocked. The message gives the reason and names a prompt that waits in the pane.                                                                                                                                                                              |
| `checkout-not-reached`           | `status`, `instructions`, `start`, `stop`  | A Claude session launched in the workspace root is not in its [checkout](../design/architecture.md#claude-launch-directory). It is preserved without instructions. Run `regroup ADDRESS`, or `start --handoff ID` for a held handoff target.                               |
| `role-check-unavailable`         | `status`                                   | `coordination-kit role check` did not run.                                                                                                                                                                                                                                 |
| `wakes-unavailable`              | `status`                                   | The wake pause could not be read.                                                                                                                                                                                                                                          |
| `coordination-unavailable`       | `status`                                   | The Coordination Kit store could not be read.                                                                                                                                                                                                                              |
| `delivery-unavailable`           | `status`                                   | `delivery-kit status` did not describe the runner.                                                                                                                                                                                                                         |
| `wake-channel-stale`             | `status`                                   | A role's wake channel runs a Coordination Kit that is no longer installed.                                                                                                                                                                                                 |
| `runner-blocked`                 | `start`, `stop`                            | Delivery Kit's runner is blocked.                                                                                                                                                                                                                                          |
| `skills-install-failed`          | `start`                                    | The [skill sync](#managed-skills) failed. The message gives the reason.                                                                                                                                                                                                    |
| `instructions-not-sent`          | `start`, `regroup`                         | A session reached its checkout, but its startup instructions were not sent. The session stays live. Run `instructions --send ADDRESS`.                                                                                                                                     |
| `handoff-prompt-not-delivered`   | `start`                                    | A held handoff target was moved to its checkout, but its handoff prompt still waits. The message names the command to run after you exit the session.                                                                                                                      |
| `group-unverified`               | `status`, `start`                          | Workspace Kit cannot verify the [group](../design/architecture.md#session-groups) of a live session in its native app. The session works. Run `regroup ADDRESS`, unless the message says that one is scheduled.                                                            |
| `regroup-skipped`                | `regroup`                                  | A session was not ready, and nothing was changed. The message gives the reason.                                                                                                                                                                                            |
| `regroup-failed`                 | `regroup`                                  | A step failed. The message names the step, where the session is and how to finish.                                                                                                                                                                                         |
| `codex-pane-hook-failed`         | `start`                                    | A Codex title event hook could not be installed. The live frontend is preserved.                                                                                                                                                                                           |
| `codex-thread-name-failed`       | `start`                                    | A Codex thread was not named.                                                                                                                                                                                                                                              |
| `wakes-not-resumed`              | `start`                                    | `start --all` kept the wake pause because it could not verify every session or the runner.                                                                                                                                                                                 |

## check

```text
workspace-kit check [ADDRESS...] [--root DIR]
```

Checks configuration. It validates `workspace-kit.json`, including its
[`tmuxSessionSuffix`](configuration.md#tmuxsessionsuffix), and checks that:

- Coordination Kit, Delivery Kit and Workspace Kit are installed and readable
  at the workspace root and inside the
  [peer ranges](../design/architecture.md#compatibility);
- no two selected roles share a
  [session name](../design/architecture.md#session-names) in one tmux session;
- each selected role's working directory exists;
- each selected Claude role that launches in the workspace root has a checkout
  path and Claude settings that the launch can use, and the root's `origin` is
  one that Remote Control accepts when it is on;
- each `delivery.notify` entry is a registered address.

It then runs `coordination-kit check` and, unless `delivery.managed` is
`false`, `delivery-kit check --root ROOT`, and lists their problems and
warnings. `check` reads no runtime state: no
process, pane, conversation or Coordination Kit store. `status` reports
runtime state, including stale wake channels.

| Field      | Value                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kits`     | `launcherVersion`, the running Workspace Kit's version; `installed`, each kit's installed version; `unreadable`; and `peerRanges`, the Coordination Kit and Delivery Kit peer ranges. An install whose `package.json` exists but cannot be read, parsed or matched to its package has version `null` and is listed in `unreadable` as `PATH: REASON`. |
| `delivery` | `managed`, and `check`: Delivery Kit's check output, `{error}` when the call fails, or `null` when `delivery.managed` is `false`, since Delivery Kit reports a root with no delivery app as a problem.                                                                                                                                                |

A kit that is missing at the workspace root or outside its peer range is a
problem, as is an unreadable install, such as
`Workspace Delivery Kit install unreadable: PATH: REASON`. A failed Delivery
Kit call is the problem `delivery-check-failed`. Delivery Kit exits 0 or 1
with a check report, or 1 without one on a runtime error, which is reported as
`{error}`.

## pick

```text
workspace-kit pick [ADDRESS...] [--root DIR]
```

Run this in an attached tmux terminal. The picker groups single-role apps under the
workspace and multi-role apps under their app. An address filters the rows, and each
app keeps its grouping when the filter selects just one role.

Enter a number to switch to its verified live pane. Dormant, unbound, and unverified
sessions appear without a number. Press Enter on an empty line to cancel. The picker
rechecks the selected role and pane before switching and starts no sessions.

The picker prints an interactive terminal list rather than a JSON report.

## status

```text
workspace-kit status [ADDRESS...] [--handoff ID] [--root DIR]
```

Reports runtime only and changes nothing: each selected session's tmux pane,
frontend and conversation, `coordination-kit role check` with its problems, the
workspace wake pause, each role's [coordination counts](#coordination-counts), and
`delivery-kit status --root ROOT` for the runner and each delivery app.

Each delivery app reports its configured `deliveryMode` (`scheduled` or `one-off`),
`initialEnabled` setting, persisted `desiredState` (`enabled` or `paused`), and
last `outcome` where available. Mode and control fields are `null` when unavailable.
An initially paused app may have an enabled persisted control after resuming.

`status --handoff ID` reports the handoff's
[target sessions](#handoff-targets) as they would launch on its target
harness. A role without a conversation on its harness is reported as
`unbound`. `start --all` skips it and `stop` leaves it alone.

`delivery.runner` has `status`, `runnerLockHeld`, `loopLockHeld`, `idle`,
`notify` (the runner's `--notify` addresses, or `null` unless its identity is
current), `identityStatus` and `deliveryKitVersion` (the attested resident
version, or `null`). When the Delivery Kit status call fails, `runner` is
`{"status": "unavailable", "reason": REASON}` and `problems` adds
`delivery-kit status unavailable: REASON`.

`complete` is `false` when `status` could not read a source for the selected
roles, and `true` otherwise:

- `coordination-kit role check` fails or prints unexpected output, so
  `roleCheck` is `null`. A role check that runs and reports failing roles is
  a complete read;
- `coordination-kit status` fails or prints unexpected output, so
  `wakes.paused` is `null` and `coordination.status` is `unavailable`;
- `coordination-kit status` reports an unavailable store, so
  `coordination.status` is `unavailable`. An `absent` store is a complete
  read;
- `delivery-kit status` fails or does not describe the runner, so
  `delivery.runner.status` is `unavailable`;
- tmux pane inspection fails, other than finding no tmux server, while a
  selected role is bound. Each bound session is then reported as `blocked`
  with the failure as its `reason`, such as `tmux inspection unavailable`.

Each of these also adds a problem. When `workspace-kit.json` or
`coordination-kit role list` cannot be read, `status` prints no report and
exits 1, or 3 when `workspace-kit.json` is missing.

These add a problem:

- a live frontend without its
  [remote configuration](configuration.md#remote-configuration):
  `ROLE: live frontend lacks matching remote configuration; preserved`;
- a live frontend outside its
  [launch mode](configuration.md#launch-mode-match):
  `ROLE: live frontend does not run in the configured MODE mode; preserved`;
- a [stale wake channel](../design/architecture.md#stale-wake-channels):
  `ROLE: wake channel runs a Coordination Kit that is no longer installed; reconnect /mcp or restart the session`;
- a live session whose [group](../design/architecture.md#session-groups) is not
  verified: `group-unverified`.

Each session has a `group`:

| Field       | Value                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `state`     | `verified`, `unverified`, `none` for a session that is not live or not configured for a group, or `unsupported` for a harness without |
| `directory` | The directory that decides the group, or `null` when it is not known                                                                  |
| `reason`    | Why the group is not `verified`                                                                                                       |

A Codex group is read through the control socket. `regroup`, when present, is
the `at`, `action` and `reason` of the conversation's last
[regroup](#regroup).

### Coordination counts

`status` runs `coordination-kit status --format json` once for the
workspace. It reads only Coordination Kit's store and configuration and runs no
Git command, and also gives the wake pause, `wakes.paused`. The report's
`coordination` field has `status`, Coordination Kit's store status, and
`roles`, three counts for each selected role:

| Count              | Coordination Kit entries                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pendingQuestions` | `pendingQuestions` whose `role`, the role that opened the question, is the role                                                                                 |
| `activeHolds`      | `activeHolds` that hold the role, as Coordination Kit's wake guard decides: scope `role` owned by the role, `role:ADDRESS` of the role, or `app:APP` of its app |
| `unread`           | `unread` originals whose `to` is the role                                                                                                                       |

A hold that the role set on another role counts for the held role, not for
its owner. A work hold holds no role and is not counted.

```json
{
  "coordination": {
    "status": "available",
    "roles": {
      "ada/art": { "pendingQuestions": 0, "activeHolds": 1, "unread": 0 },
      "ada/tech": { "pendingQuestions": 1, "activeHolds": 0, "unread": 1 }
    }
  }
}
```

`status` is `absent`, with every count `0`, when the workspace has no store
yet. When the call fails, its output is unexpected or the store is
unavailable, `status` is `unavailable` with a `reason`, every count is `null`,
and the report adds the problem `coordination-kit status unavailable: REASON`.
An unavailable store's reason is its refusal code, such as `store-unreadable`
or `journal-corrupt`. The counts come from Coordination Kit's records;
Workspace Kit does not read prompts from panes. A stale wake channel does not
change the counts.

## instructions

```text
workspace-kit instructions ADDRESS... [--send] [--root DIR]
workspace-kit instructions [ADDRESS...] --handoff ID [--root DIR]
```

Writes the [startup instructions](../design/architecture.md#startup-instructions)
of each selected role and reports them. `--handoff` writes the startup
instructions of each [handoff target](#handoff-targets), as `start --handoff`
does.

`--send` sends the startup instructions to each verified live session whose
frontend matches its
[remote configuration](configuration.md#remote-configuration) and
[launch mode](configuration.md#launch-mode-match). It is all or nothing
across the selected roles. When the report lists any problem, such as a
blocked session, a missing working directory, or a live frontend without its
remote configuration or launch mode, it sends nothing: every selected role
reports its orientation as `not-sent`, and the command exits 1. Fix the problem, or select
only the ready roles, and run it again.

Before each send, `instructions --send` runs
`coordination-kit role check ADDRESS`. A role that fails it blocks only
itself: its orientation is reported as `not-sent` and the command exits 1.
When the send itself fails, the orientation is reported as `unavailable` and
the command exits 1, since its outcome is unverified.

## start

```text
workspace-kit start ADDRESS... [--new] [--root DIR]
workspace-kit start --all [--new] [--root DIR]
workspace-kit start [ADDRESS...] --handoff ID [--new] [--root DIR]
```

Keeps live sessions and launches missing or exited ones. It needs `ADDRESS`,
`--all` or `--handoff`, and `--all` combines with neither. `--all` selects every registered role, starts the workspace's Delivery Kit runner when
the workspace [manages it](../design/architecture.md#runner-lifecycle) and it
is missing, and resumes wakes after verifying every session. With `ADDRESS` it
leaves the runner alone and keeps the wake pause.

| Step                      | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live session              | Kept. One whose frontend lacks its [remote configuration](configuration.md#remote-configuration) or [launch mode](configuration.md#launch-mode-match) is reported as blocked, and `start --all` keeps the wake pause.                                                                                                                                                                                                                                                                                   |
| Guard                     | Runs `coordination-kit role check ADDRESS` before each launch. A role that fails it, or whose working directory is missing, is reported as blocked without launching it.                                                                                                                                                                                                                                                                                                                                |
| Launch                    | In the role's [working directory](../design/architecture.md#working-directories), or for Claude its [launch directory](../design/architecture.md#claude-launch-directory), and its tmux window named after its [session name](../design/architecture.md#session-names), with `claude --resume`, `codex resume` or `vibe --resume`, and the option of its [launch mode](configuration.md#launch-modes). Codex uses the control socket that `coordination-kit role list` reports.                         |
| Window placement          | A session missing from an existing tmux session gets a new window at its alphabetical place by window name: before the first window, in index order, whose name sorts after it, or after the last window. Existing windows are never moved or renumbered. A completed Codex handoff may relaunch its exact target.                                                                                                                                                                                      |
| Claude prompt             | Watches each launched Claude pane for up to 60 seconds for Claude's development-channels warning ("Loading development channels"). When the warning names exactly the `coordination-kit` server and has the local-development option selected, sends Enter to confirm it.                                                                                                                                                                                                                               |
| Claude group and checkout | With Remote Control on, verifies the [group](../design/architecture.md#session-groups) of each launched session and reconnects it when needed, and reports `group`. A session launched in the workspace root then moves to its [checkout](../design/architecture.md#claude-launch-directory): `start` types `/cd CHECKOUT` at an empty prompt, waits a bounded time, and reports `launchCwd` and `orientation`. A session that does not arrive, or exits first, is blocked with `checkout-not-reached`. |
| Codex thread name         | Names the thread of each launched or kept Codex session with its [session title](../design/architecture.md#codex-thread-names). Each such role reports `nameStatus`: `set`, `unchanged`, or `failed` with `nameReason`.                                                                                                                                                                                                                                                                                 |
| Instructions              | Sends each launched session its [startup instructions](../design/architecture.md#startup-instructions) after verifying the exact live binding.                                                                                                                                                                                                                                                                                                                                                          |

The development-channels warning is the only prompt Workspace Kit answers. A
launched Claude role is reported as blocked when the pane shows a
directory-trust prompt or any other prompt, when the pane is unavailable, when
no warning appears within 60 seconds, or when the warning is still shown at
the timeout. A Codex thread name failure never blocks the launch: `start` adds
a `codex-thread-name-failed` problem with the message
`ROLE: Codex thread name not set: REASON` and exits 1.

`--handoff ID` prepares held [handoff targets](#handoff-targets) or relaunches
accepted targets of a completed Codex handoff when needed. `--new` creates each Claude or Vibe conversation with its
registered ID, launched with `--session-id`; with `--handoff`, each Claude or Vibe
target gets a fresh ID instead, as [Handoff targets](#handoff-targets)
describes. Without both `--handoff` and `--new`, a role with no conversation on
the target harness is reported as blocked. `--new` never creates a Codex
thread and reports each Codex session as blocked; see
[Prepare a handoff target](../guides/operations.md#prepare-a-handoff-target).

Vibe startup reports its instructions and orientation. An existing exact Vibe binding
with unknown existence may resume, and the live `session_start` hook must verify its
new frontend. A failed native verification reports the observed reason. A pending orientation
stored for Vibe with no accepted wake recommends manual `coordination-kit msg inbox`.
A held launch requests its handoff prompt and writes an instructions
artifact; inbox orientation stays held until handoff completion.

`runner` is a single entry, `kept`, `started` or `blocked`, or `null` when
`start` left the runner alone; see
[Runner lifecycle](../design/architecture.md#runner-lifecycle). `wakes`
reports `paused`, `resumed` and any `reason`.

### Managed skills

Before launching anything, every `start` syncs Workspace Kit's
[managed skills](../design/architecture.md#managed-skills) into the workspace
root and reports the result as `skillSync`:

| Field     | Meaning                                 |
| --------- | --------------------------------------- |
| `updated` | The managed skills whose files changed. |

The sync only copies skill folders into `.agents/skills`, creating it when it
is missing; Coordination Kit's `role join` at the root creates the
`.claude/skills` link and checks the layout. When a write fails, `start`
reports `skillSync: null`, no sessions and a `skills-install-failed` problem
with the reason, launches nothing and exits 1. `check` does not sync or
inspect the skills.

## regroup

```text
workspace-kit regroup ADDRESS... [--when-idle] [--root DIR]
workspace-kit regroup --all [--when-idle] [--root DIR]
```

Puts live sessions under their [group](../design/architecture.md#session-groups)
in the native app. It never launches, stops or restarts a session, and handles
up to four at once. Each entry of `sessions` has an `action`:

| `action`    | Meaning                                                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `regrouped` | The group was corrected and verified, or a session outside its checkout was moved there.                                                                                                         |
| `unchanged` | The group is verified, the session has none, or the session is not running. Nothing was typed or written.                                                                                        |
| `skipped`   | The session is busy, holds a draft, is in copy mode, shows a dialog, has a question in `coordination-kit question list --state pending`, or could not be verified. Nothing was typed or written. |
| `failed`    | A step failed. `reason` names the step, the session's directory and how to finish.                                                                                                               |
| `scheduled` | The session runs the command itself. A detached `regroup --when-idle` in the tmux server regroups it once it is idle, for up to 10 minutes, and [`status`](#status) shows the outcome.           |

A session that an interrupted `start` or `regroup` left outside its checkout is
[finished from there](../design/architecture.md#session-groups). Its entry adds
the `orientation` of its startup instructions.

`regroup` exits 1 when a session is `skipped` or `failed`, or its startup
instructions were not sent. It holds the same
locks as `start` and `stop`, so it fails while one of them runs. With
`--when-idle` it waits without the locks.

## stop

```text
workspace-kit stop ADDRESS... [--root DIR]
workspace-kit stop --all [--root DIR]
```

`stop` needs `ADDRESS` or `--all`, not both. `--all` pauses automatic wakes, asks Delivery Kit to stop the
runner once every app is idle when the workspace manages it, and exits every
registered session. With `ADDRESS`, exits only the selected sessions, with the
same pending-prompt guard, and leaves wakes and the runner alone; the report
then has `runner` and `wakes` set to `null`.

`stop` requests a normal exit from each verified frontend on the role's
effective harness. A verified exit is reported as stopped. Registered IDs,
queued input, recorded questions and delivery controls are preserved. Known
pending prompts stay open: frontends of roles with a question in
`coordination-kit question list --state pending`, and panes that show a
prompt. `runner` is `stopped`, `already-stopped` or `blocked`, or `null` when
`stop` leaves the runner alone, and a blocked `stop` names the Delivery Kit
failure in its `reason`.

## project-check and project-assign

```text
workspace-kit project-check --project ID ADDRESS... [--root DIR]
workspace-kit project-assign --project ID ADDRESS... [--root DIR]
```

Inspect or assign the native Codex project of explicitly selected sessions.
Both commands require the UUID of an existing native project and one or more
registered role addresses on their effective Codex harness. Each selected role
must have a distinct registered thread ID on the workspace's Codex control
socket. The commands support the native project API in Codex 0.179.0.

`project-check` reads the project and each exact thread, including its saved
working directory and project ID. It exits 1 for a membership mismatch.
`project-assign` requires an explicit assignment request. It checks the full selection first, then
rechecks the registered bindings before changing the project ID of each
selected thread as needed. It verifies the native thread ID, project ID and
working directory after the update. A failure after an earlier change may
leave a partially assigned selection. Repeat `project-check` on the same
explicit scope to inspect it, then retry `project-assign` if needed.

A completed native check or assignment prints one JSON report:

```text
{schema: 1, revision, project: {id, name},
 threads: [{role, threadId, cwd, projectId, previousProjectId}], ok}
```

Exit 0 confirms the selection matches the requested project. Exit 1 indicates
an observed mismatch or a native API failure. Exit 3 reports a structured refusal on stderr: `project-role-unverified`,
`project-thread-ambiguous`, `project-socket-unavailable` or `project-registry-changed`. The common
`unknown-address` refusal applies to address selection.

These commands leave the registered checkouts, conversation IDs, tmux windows
and all other projects and sessions intact. `start` and `rebind` leave native
project membership as it is. See
[Verify native project membership](../guides/operations.md#verify-native-project-membership).

## rebind

```text
workspace-kit rebind --pane %ID [--root DIR]
```

Reconciles a Codex thread change in one verified managed pane. `start` installs a
pane-local title event hook and invokes the same command for the initial attach.
The command needs Coordination Kit 24.1 or later for a new binding.

A fresh unnamed thread must expose the full UUID and matching truncated ID in
its pane title. The command checks the exact pane, registered role, process,
control socket, checkout and recorded reset lineage, then calls Coordination
Kit's `role rebind`. Coordination Kit owns native verification and the binding
change. Workspace Kit repairs the pane markers and thread name and sets
`@codex_thread_short` to the final 12 hexadecimal digits of the verified ID.
The option is empty when the current ID is unknown. A tmux title format should also
hide the option for a dead pane (`#{?pane_dead,,#{@codex_thread_short}}`) because
a process can die without emitting a final title. Coordination Kit retains at most
16 prior reset IDs. If the original resume ID falls outside that lineage, the
command refuses further changes in that frontend. Exit it at an idle boundary
and resume the current registered ID with `start ADDRESS`. The hook keeps other local
hook entries and reports a conflict if installation would shadow an inherited
hook. A hook failure appears in the `start` report while the frontend and other
selected launches continue. `status` reads these facts without rebinding.

## help

```text
workspace-kit help [COMMAND]
```

Prints the help of `COMMAND`, the same text as `workspace-kit COMMAND --help`,
or without `COMMAND` the top-level help, and exits 0. An unknown `COMMAND` is a
usage error.

## version

```text
workspace-kit --version [--json]
```

Prints the package version and exits 0. `--json` prints
`{"schema": 1, "version", "distSha256"}`, where `distSha256` is the SHA-256 of
the running CLI file, like `coordination-kit --version --json`.
