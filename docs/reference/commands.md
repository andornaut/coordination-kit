# Commands

[Setup, commands and docs](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/setup-commands-and-docs.md) has the reasons behind the setup, the options and
the output.

## Usage

```text
workspace-kit COMMAND [ADDRESS...] [options]
workspace-kit help [COMMAND]
workspace-kit --version
```

| Command                               | Does                                                    | Without a selection                             |
| ------------------------------------- | ------------------------------------------------------- | ----------------------------------------------- |
| [`init`](#init)                       | Sets up a workspace root, or adds an app to it          | Needs `--app`                                   |
| [`check`](#check)                     | Checks the configuration and kit installs               | Checks every crew                               |
| [`status`](#status)                   | Reports sessions, crews, wakes and the runner           | Reports every session                           |
| [`pick`](#pick)                       | Switches to a verified live session in tmux             | Lists every session                             |
| [`instructions write`](#instructions) | Writes startup instructions                             | Writes every session's                          |
| [`instructions send`](#instructions)  | Writes startup instructions and sends them              | A usage error                                   |
| [`start`](#start)                     | Starts sessions, and with `--harness` creates them      | Starts every crew, the managed runner and wakes |
| [`restart`](#restart)                 | Stops sessions and starts them again                    | A usage error                                   |
| [`stop`](#stop)                       | Ends sessions within a bounded time                     | A usage error                                   |
| [`regroup`](#regroup)                 | Corrects the group of live sessions in their native app | A usage error                                   |
| [`help`](#help)                       | Prints help                                             | Prints the top-level help                       |

Kit code runs one more command, [`rebind`](#rebind), which the help does not list.

`workspace-kit --help` lists the commands, and `workspace-kit COMMAND --help` the options of one.

The kits are installed in the workspace root, so `workspace-kit` stands for
`npx --no-install workspace-kit` in the root. From another directory it is
`npm --prefix ROOT exec -- workspace-kit` with `--root ROOT`, the form that
[`init`](#init) prints.

### Root

The root is `--root DIR`, else `COORDINATION_KIT_ROOT`, else the working directory. A
directory in a linked worktree means the same directory of the primary checkout. Every command
except [`init`](#init) reads [`workspace-kit.json`](configuration.md) at the root.

### Selection

```text
[ADDRESS...] [--session NAME]... [--harness HARNESS]
```

- `ADDRESS` is a crew, `APP` or `APP/CREW`, as `coordination-kit crew list` prints it. `APP` alone
  means every crew of the app.
- `--session NAME` is one session, by its [name](../design/architecture.md#session-names). It adds
  to the crews that ADDRESS selects.
- `--harness HARNESS` keeps only the sessions of that harness: `claude`, `codex`, `mistral`, `pi`
  or `pi-roam`. For `start` it also [creates](#start) missing ones, so it does not go with
  `--session`.
- `--all` is every session. `stop`, `restart`, `regroup` and `instructions send` need it, or
  another selection.

A session name is never an ADDRESS. When no crew or app has the name, the refusal gives the
`--session` form.

### Options

| Option                | Commands                                          | Meaning                                                                                                |
| --------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `--root DIR`          | All                                               | See [Root](#root).                                                                                     |
| `--format text\|json` | All                                               | The [output format](#output-and-exit-status), text by default.                                         |
| `-h`, `--help`        | All                                               | Show the command's help, or the top-level help without a command.                                      |
| `--session NAME`      | All that select sessions                          | See [Selection](#selection). Can be given more than once.                                              |
| `--all`               | `stop`, `restart`, `regroup`, `instructions send` | See [Selection](#selection).                                                                           |
| `--harness HARNESS`   | All that select sessions                          | See [Selection](#selection).                                                                           |
| `--crew CREW`         | `init`                                            | A crew that the one app of `--app` is to have. Can be given more than once.                            |
| `--app PATH`          | `init`                                            | The primary checkout of an app. Can be given more than once.                                           |
| `--count N`           | `start`                                           | The least number of sessions of the harness in each crew, from 1 to 99. Defaults to 1.                 |
| `--trust PATH`        | `start`                                           | The user agrees that the harness trusts exactly this [directory](#trust). Can be given more than once. |
| `--now`               | `stop`, `restart`                                 | Interrupt a running turn at once instead of waiting for its end.                                       |
| `--when-idle`         | `regroup`                                         | Wait up to 10 minutes until each session is idle, then regroup it.                                     |
| `--pane %ID`          | `rebind`                                          | The tmux pane of the managed Codex frontend.                                                           |

`--root`, `--format`, `--help` and `--version` are global: they may come
before or after the command, anywhere before `--`.
`workspace-kit --root DIR status` and `workspace-kit status --root DIR` are
the same. Each other option belongs to the commands listed above.

### Output and exit status

Commands that report results print one report on stdout. It is short text by default, for the
person or agent that ran the command. The text can change in any release. `--format json` prints
the whole report as one line for a program, and this reference gives its fields. `schema` comes
first: 4 for `instructions write` and `instructions send`, 2 for `init` and `rebind`, and 3 for the
others. It rises when a field changes its shape or is removed, and not when a field is added. `ok`
is `true` when `problems` is empty. `rebind`, which a tmux hook runs, always prints JSON. `pick` and
`help` always print text.

stdout has the answer to what was asked, and stderr has why a command did not do it. In text, each
[problem](#problems) is one line, and nothing is on both:

- `check`, `status` and `instructions write` print problems and warnings on stdout, and then their
  count, such as `2 problems, 1 warning` or `No problems`;
- `init`, `start`, `stop`, `restart`, `regroup` and `instructions send` print on stdout what they
  did, and problems and warnings on stderr.

A usage error prints the message and a hint on stderr, and never the value of an option:

```text
workspace-kit: unknown option --bogus
Hint: run workspace-kit start --help
```

A failure prints `workspace-kit: MESSAGE` on stderr. A refusal prints
`workspace-kit: REASON (CODE)`, or with `--format json` one line `{"error": CODE, "reason": REASON}`
with the fields below.

| Exit | Meaning                                                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | Success                                                                                                                                                            |
| 1    | The command found or had problems, or it failed. For `status`, only a source that it [could not read](#status) counts, and for `instructions write` only a failure |
| 2    | Usage error                                                                                                                                                        |
| 3    | Refusal                                                                                                                                                            |

| Refusal           | Field     | Meaning                                                                                             |
| ----------------- | --------- | --------------------------------------------------------------------------------------------------- |
| `config-missing`  | `path`    | `workspace-kit.json` is missing                                                                     |
| `config-invalid`  | `path`    | `workspace-kit.json` is invalid                                                                     |
| `address-unknown` | `address` | No crew or app has the ADDRESS                                                                      |
| `session-unknown` | `session` | No session has the name                                                                             |
| `kit-missing`     |           | A kit that the command needs is not installed                                                       |
| `kit-unreadable`  |           | A needed kit's `package.json` cannot be read                                                        |
| `kit-unsupported` |           | A needed kit is outside the [versions](../design/architecture.md#compatibility) that this one reads |

[`init`](#init) has its own refusals.

| Command                                   | Report                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `check`                                   | `revision`, `kits`, `coordination.check`, `delivery` (`managed`, `configuredBy` and `check`), `problems` and `warnings`                                                                                |
| `status`                                  | `complete`, `revision`, `verification`, `codexControlSocket`, `crewCheck`, `wakes`, `coordination`, `delivery` (`managed`, `configuredBy`, `runner` and `apps`), `sessions`, `problems` and `warnings` |
| `instructions write`, `instructions send` | `revision`, `verification`, `codexControlSocket`, `sessions` with each session's `instructions` (`path` and `hash`) and, after a send, its `orientation`, `problems` and `warnings`                    |
| `start`, `restart`                        | `sessions`, `runner`, `wakes` (`paused`, `resumed` and any `reason`), any `detachedOutput`, `problems` and `warnings`                                                                                  |
| `regroup`                                 | `sessions` (`name`, `harness`, `action`, `reason`, `group` and any `orientation`), any `detachedOutput`, `problems` and `warnings`                                                                     |
| `stop`                                    | `sessions`, `runner`, `wakes` (`paused`), any `detachedOutput`, `problems` and `warnings`                                                                                                              |
| `init`, `rebind`                          | See [`init`](#init) and [`rebind`](#rebind)                                                                                                                                                            |

`verification` in the `status` and `instructions` reports is a fixed note:
the native project, pending questions, quota and Remote Control
connection need separate verification. In both reports, each
`sessions` entry has the session's `name`, `crew`, `lead`, `harness`,
`conversation`, `state`, tmux session and pane, working directory `cwd`, launch
[mode](configuration.md#launch-modes) and, for a Claude session that launches
elsewhere, `launchCwd`. A blocked session has a `reason`. A live
Claude session that shows a question to the user has `waitsForAnswer: true`, which is no problem.

### Problems

`problems` and `warnings` are lists of `{code, message, subject, path, line}` objects. `code` is
stable and `message` is for people. `subject` is what to fix: a session, crew, app, kit or file.
Workspace Kit's own entries always have it. `path` and `line` appear only on entries from
Coordination Kit or Delivery Kit that give them:

```json
{
  "code": "working-directory-missing",
  "message": "working directory missing: /workspace/tech",
  "subject": "example/tech"
}
```

The text form is one line, which starts with `error` for a problem and `warning` for a warning. A
path that is relative to an app follows the app:

```text
error: example/tech: working directory missing: /workspace/tech (working-directory-missing)
error: ada:docs/work/ada-0001.md:3: MESSAGE (CODE)
```

`check` lists the problems and warnings of
[`coordination-kit check`](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#check),
and `status` those of
`coordination-kit crew check`,
as Coordination Kit reports them, with Coordination Kit's codes. `check` also
lists the [problems](https://github.com/andornaut/delivery-kit/blob/main/docs/reference/commands.md#problems)
and warnings of `delivery-kit check`, with Delivery Kit's codes, absolute
paths and, for an app's entry, the app ID as `subject`. The table lists
Workspace Kit's own codes.

| Code                             | Commands                                   | Meaning                                                                                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config-invalid`                 | `check`                                    | `workspace-kit.json` is invalid.                                                                                                                                                                                                                                           |
| `crew-list-unavailable`          | `check`                                    | `coordination-kit crew list` failed.                                                                                                                                                                                                                                       |
| `kit-missing`                    | `check`                                    | A kit is not installed at the workspace root.                                                                                                                                                                                                                              |
| `kit-unreadable`                 | `check`                                    | A kit's installed `package.json` cannot be read.                                                                                                                                                                                                                           |
| `kit-unsupported`                | `check`                                    | An installed kit is outside its peer range, or the installed Coordination Kit has an interface number that this version does not read.                                                                                                                                     |
| `notify-address-unknown`         | `check`                                    | A `delivery.notify` entry is neither a crew address nor an app.                                                                                                                                                                                                            |
| `coordination-check-failed`      | `check`                                    | `coordination-kit check` did not run.                                                                                                                                                                                                                                      |
| `delivery-check-failed`          | `check`                                    | `delivery-kit check` did not run.                                                                                                                                                                                                                                          |
| `working-directory-missing`      | `check`, `status`, `instructions`          | A working directory is missing.                                                                                                                                                                                                                                            |
| `checkout-path-unsupported`      | `check`, `status`, `instructions`, `start` | `/cd` cannot safely name the checkout. Its path must have at most 200 characters, only letters, digits, `.`, `_`, `+`, `-` and `/`.                                                                                                                                        |
| `checkout-settings-invalid`      | `check`, `status`, `instructions`, `start` | A user or checkout Claude settings file that a [launch from the root](../design/architecture.md#claude-launch-directory) needs is unreadable or invalid, or has an unsupported `SessionStart` hook or `autoMemoryDirectory`. The message names the file, not its contents. |
| `remote-control-origin-rejected` | `check`, `status`                          | Claude Remote Control is on, a selected Claude session launches in the workspace root, and the root's `origin` URL has a path segment named `.git`, which Remote Control refuses.                                                                                          |
| `remote-configuration-mismatch`  | `status`, `instructions`                   | A live frontend lacks its [remote configuration](configuration.md#remote-configuration).                                                                                                                                                                                   |
| `mode-mismatch`                  | `status`, `instructions`                   | A live frontend does not run in its [launch mode](configuration.md#launch-mode-match).                                                                                                                                                                                     |
| `wake-server-invalid`            | `status`, `instructions`                   | A session's wake server cannot be configured.                                                                                                                                                                                                                              |
| `tmux-unavailable`               | `status`                                   | tmux inspection failed, so each selected session is blocked.                                                                                                                                                                                                               |
| `pi-roam-unavailable`            | `status`, `instructions`                   | The Pi Roam server cannot be asked, or reports a state that this version does not know, so the state of the Pi Roam session is unknown. The message gives the reason.                                                                                                      |
| `session-blocked`                | `status`, `instructions`, `start`, `stop`  | A session is blocked. The message gives the reason and names a prompt that waits in the pane.                                                                                                                                                                              |
| `checkout-not-reached`           | `status`, `instructions`, `start`          | A Claude session launched in the workspace root is not in its [checkout](../design/architecture.md#claude-launch-directory).                                                                                                                                               |
| `crew-check-unavailable`         | `status`                                   | `coordination-kit crew check` did not run.                                                                                                                                                                                                                                 |
| `wakes-unavailable`              | `status`                                   | The wake pause could not be read.                                                                                                                                                                                                                                          |
| `coordination-unavailable`       | `status`                                   | The Coordination Kit store could not be read.                                                                                                                                                                                                                              |
| `delivery-unavailable`           | `status`                                   | `delivery-kit status` did not describe the runner.                                                                                                                                                                                                                         |
| `wake-server-stale`              | `status`                                   | A session's wake server runs a Coordination Kit that is no longer installed.                                                                                                                                                                                               |
| `runner-blocked`                 | `start`, `stop`                            | Delivery Kit's runner is blocked.                                                                                                                                                                                                                                          |
| `session-not-created`            | `start`                                    | A crew got no new session. Its other sessions still start.                                                                                                                                                                                                                 |
| `directory-not-trusted`          | `start`                                    | The harness does not trust a directory of a session, and the user has not [agreed](#trust) to it. The other sessions still start.                                                                                                                                          |
| `instructions-not-sent`          | `start`, `regroup`, `instructions`         | A session's startup instructions were not sent. After `start` and `regroup` the session is live.                                                                                                                                                                           |
| `group-unverified`               | `status`, `start`                          | Workspace Kit cannot verify the [group](../design/architecture.md#session-groups) of a live session in its native app. The session works.                                                                                                                                  |
| `regroup-skipped`                | `regroup`                                  | A session was not ready, and nothing was changed. The message gives the reason.                                                                                                                                                                                            |
| `regroup-failed`                 | `regroup`, `start`                         | A step failed. The message names the step, where the session is and how to finish. After `start`, the regroup of a busy session could not be scheduled.                                                                                                                    |
| `codex-pane-hook-failed`         | `start`                                    | A Codex title event hook could not be installed. The live frontend is preserved.                                                                                                                                                                                           |
| `codex-thread-name-failed`       | `start`                                    | A Codex thread was not named.                                                                                                                                                                                                                                              |
| `codex-thread-grouping-failed`   | `start`                                    | A Codex conversation was not moved to its group's directory.                                                                                                                                                                                                               |
| `codex-turn-not-interrupted`     | `stop`                                     | A stopped session's turn can still run in the Codex app server.                                                                                                                                                                                                            |
| `wakes-not-resumed`              | `start`                                    | `start` kept the wake pause because it could not verify every session or the runner.                                                                                                                                                                                       |

## init

```text
workspace-kit init --app PATH [--app PATH]... [--crew CREW]... [--root DIR]
```

Sets up a workspace root and registers each PATH as an app. The root and each
PATH must be the top of a primary Git checkout, not a linked worktree. The root
is `--root` or the working directory. `COORDINATION_KIT_ROOT` is not read,
because in an agent's session it names that session's workspace.

`--crew CREW` says that the app of the one `--app` is to have this
[crew](../design/architecture.md#crews-and-sessions). It can be given more than once. A new app needs at
least two, and the first is its default. An app that is already registered gets the ones it lacks through
`coordination-kit crew add`, and its only crew is then called `main`.

`init` does the following, and leaves alone what is there already:

- adds `/node_modules/` and `/.*-kit/` to the root's `.gitignore`;
- installs Coordination Kit and Workspace Kit with npm when they are missing and pins
  them in `package.json`: Workspace Kit at the version that runs, Coordination Kit at
  the version it was tested with. A kit that `package.json` names keeps its version;
- registers each app in `coordination-kit.json`, whose ID is the name of its
  directory in lower case. An ID longer than eight characters gets a `short`
  without the words it shares with other apps, which you can change;
- creates `workspace-kit.json` with only its `schema`;
- creates `docs/work/` in each app that it adds;
- creates `docs/crews/CREW.md` in the app for each crew without instructions, for you to
  fill in. An `instructionsRoot` that the configuration has is kept;
- runs `coordination-kit init`, which writes Coordination Kit's
  [general rules](../design/architecture.md#startup-instructions) for each app;
- runs [`check`](#check).

It commits nothing, starts no session and answers no trust prompt.

| Field                  | Value                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`                   | `true` when `check` lists no problem                                                                                                                                                        |
| `root`                 | The workspace root                                                                                                                                                                          |
| `apps`                 | Each PATH's app `id`, `path` and `action`: `added`, `crews-added` or `unchanged`                                                                                                            |
| `kits`                 | As in [`check`](#check)                                                                                                                                                                     |
| `changed`              | The files to commit                                                                                                                                                                         |
| `problems`, `warnings` | Those of `check`                                                                                                                                                                            |
| `next`                 | The `start` command of each harness whose client is on `PATH`, with `HARNESS` when none is, or the `check` command when there is a problem other than `remote-missing`. Any problem exits 1 |

`init` exits 3 before it changes anything with one of these refusals:

| Error                  | Meaning                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `checkout-not-primary` | The root or a PATH is not the top of a primary Git checkout                                          |
| `config-invalid`       | A JSON file in the root cannot be read, or `coordination-kit.json` has another `schema`              |
| `app-id-unavailable`   | Another app has the ID, or the directory's name gives none. Add the app to the file yourself         |
| `crew-alone`           | A new app got one `--crew`. Name at least two, or none                                               |
| `kit-unsupported`      | An installed kit is unreadable or outside the [peer ranges](../design/architecture.md#compatibility) |

## check

```text
workspace-kit check [ADDRESS...] [--session NAME]... [--harness HARNESS] [--root DIR]
```

Checks configuration. It validates `workspace-kit.json`, including its
[`tmuxSessionSuffix`](configuration.md#tmuxsessionsuffix), and checks that:

- Coordination Kit and Workspace Kit are installed and readable at the workspace
  root and inside the [peer ranges](../design/architecture.md#compatibility), and
  Delivery Kit too when it is installed or
  [delivery is configured](configuration.md#delivery);
- the working directory of each selected session's crew exists;
- each selected Claude session that launches in the workspace root has a checkout
  path and Claude settings that the launch can use, and the root's `origin` is
  one that Remote Control accepts when it is on;
- each `delivery.notify` entry is a crew address or an app.

It then runs `coordination-kit check` and, when delivery is configured,
`delivery-kit check --root ROOT`, and lists their problems and warnings. `check` reads no runtime state: no
process, pane, conversation or Coordination Kit store. `status` reports
runtime state.

| Field      | Value                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kits`     | `launcherVersion`, the running Workspace Kit's version; `installed`, each kit's installed version; `coordinationInterface`, the interface number of the installed Coordination Kit or `null`; `unreadable`; and `peerRanges`, the Coordination Kit and Delivery Kit peer ranges. An install whose `package.json` exists but cannot be read, parsed or matched to its package has version `null` and is listed in `unreadable` as `PATH: REASON`. |
| `delivery` | `managed`; `configuredBy`, what [configures delivery](configuration.md#delivery); and `check`: Delivery Kit's check output, `{error}` when the call fails, or `null` when delivery is not configured or the kit is not installed.                                                                                                                                                                                                                |

Delivery Kit exits 0 or 1 with a check report, or 1 without one on a runtime
error, which is the failed call.

## pick

```text
workspace-kit pick [ADDRESS...] [--session NAME]... [--harness HARNESS] [--root DIR]
```

Run this in an attached tmux terminal. The picker lists the crews of single-crew
apps under the workspace and the others under their app.

Enter a number to switch to its verified live pane. Crews without a session and
sessions that are not live appear without a number. Press Enter on an empty line
to cancel. The picker checks the session and pane again before it switches, and
starts no session. It prints a list rather than a report.

## status

```text
workspace-kit status [ADDRESS...] [--session NAME]... [--harness HARNESS] [--root DIR]
```

Reports runtime only and changes nothing: each selected session's tmux pane,
conversation and group, `coordination-kit crew check` with its problems, the
workspace wake pause, each crew's [coordination counts](#coordination-counts) and, when
[delivery is configured](configuration.md#delivery), `delivery-kit status --root ROOT` for the runner
and each delivery app.

Each delivery app reports its configured `deliveryMode` (`scheduled` or `one-off`),
`initialEnabled` setting, persisted `desiredState` (`enabled` or `paused`), and
last `outcome` where available. Mode and control fields are `null` when unavailable.
An initially paused app may have an enabled persisted control after resuming.

`delivery.runner` has `status`, `runnerLockHeld`, `loopLockHeld`, `idle`,
`notify` (the runner's `--notify` addresses, or `null` unless its identity is
current), `identityStatus` and `deliveryKitVersion` (the attested resident
version, or `null`). Without configured delivery, `runner` is `{"status": "not configured"}` and
`apps` is empty. When the Delivery Kit status call fails, `runner` is
`{"status": "unavailable", "reason": REASON}` and `problems` adds
`delivery-unavailable`.

`complete` is `false`, and the exit code 1, when `status` could not read a source:

- `coordination-kit crew check` fails or prints unexpected output, so
  `crewCheck` is `null`. A check that runs and reports failing sessions is
  a complete read;
- `coordination-kit status` fails or prints unexpected output, so
  `wakes.paused` is `null` and `coordination.status` is `unavailable`;
- `coordination-kit status` reports an unavailable store, so
  `coordination.status` is `unavailable`. An `absent` store is a complete
  read;
- `delivery-kit status` fails or does not describe the runner, so
  `delivery.runner.status` is `unavailable`;
- tmux pane inspection fails, other than finding no tmux server. Each selected
  session is then reported as `blocked`
  with the failure as its `reason`, `tmux inspection unavailable: CAUSE`.

Each of these also adds a problem. When `workspace-kit.json` or
`coordination-kit crew list` cannot be read, `status` prints no report and
exits 3 when Workspace Kit refuses, or else 1.

A live session also adds a problem when it lacks its
[remote configuration](configuration.md#remote-configuration) or
[launch mode](configuration.md#launch-mode-match), when its
[wake server](../design/architecture.md#stale-wake-servers) is stale, and when its
[group](../design/architecture.md#session-groups) is not verified.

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
`crews`, two counts for the crew of each selected session, and without a
selection for every crew:

| Count              | Coordination Kit entries       |
| ------------------ | ------------------------------ |
| `pendingQuestions` | `pendingQuestions` of the crew |
| `unread`           | `unread` messages to the crew  |

```json
{
  "coordination": {
    "status": "available",
    "crews": {
      "ada/art": { "pendingQuestions": 0, "unread": 0 },
      "ada/tech": { "pendingQuestions": 1, "unread": 1 }
    }
  }
}
```

`status` is `absent`, with every count `0`, when the workspace has no store
yet. When the call fails, its output is unexpected or the store is
unavailable, `status` is `unavailable` with a `reason`, every count is `null`,
and the report adds the problem `coordination-unavailable`.
An unavailable store's reason is its refusal code, such as `store-unreadable`
or `journal-corrupt`. The counts come from Coordination Kit's records;
Workspace Kit does not read prompts from panes.

## instructions

```text
workspace-kit instructions write [ADDRESS...] [--session NAME]... [--harness HARNESS] [--root DIR]
workspace-kit instructions send [ADDRESS...] [--session NAME]... [--harness HARNESS]|--all [--root DIR]
```

`write` writes the [startup instructions](../design/architecture.md#startup-instructions)
of each selected session and reports their path and hash.

`send` also sends them, or [what changed](../design/architecture.md#startup-instructions)
since the last copy, to each session that is live, verified, and in its
[remote configuration](configuration.md#remote-configuration) and
[launch mode](configuration.md#launch-mode-match). Any other session reports its
`orientation` as `not-sent` with the reason. When the send itself fails, its
outcome is unverified and the orientation is `unavailable`. Both exit 1.

## start

```text
workspace-kit start [ADDRESS...] [--session NAME]... [--harness HARNESS [--count N]] [--trust PATH]... [--root DIR]
```

Launches the selected sessions that do not run, which resumes their
conversations, each on its own harness. It creates none, and fails when the selected
crews have no session.

With `--harness` it takes only the sessions of that harness, and
[creates](../design/architecture.md#new-conversations) sessions until the crew has at
least `--count` of it. This sets up a crew, and brings a second harness into a
running one.

Running sessions are left alone, so repeating it changes nothing. It is the command
after a reboot, a crash or a power loss. It first starts the Codex app server when it
starts Codex sessions, unless that runs. When a harness's server does not start,
`start` without `--harness` blocks the sessions of that harness and starts the others.

It deletes the private files of conversations that no session has.

Without `ADDRESS` or `--session` it selects every crew, also starts the workspace's Delivery Kit
runner when the workspace [manages it](../design/architecture.md#runner-lifecycle)
and it is not running. With either it leaves the runner alone. Either way it
resumes paused wakes after verifying every selected session.

| Step                      | Behaviour                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live session              | Kept. One whose frontend lacks its [remote configuration](configuration.md#remote-configuration) or [launch mode](configuration.md#launch-mode-match) is reported as blocked, and wakes stay paused.                                                                                                                                                       |
| Guard                     | Runs `coordination-kit crew check` once before the launches. A session that fails it, or whose working directory is missing, is blocked without a launch.                                                                                                                                                                                                  |
| Join                      | Runs `coordination-kit crew join` just before each launch, which gives the session's work items for its instructions.                                                                                                                                                                                                                                      |
| Launch                    | In the crew's [working directory](../design/architecture.md#working-directories), or for Claude its [launch directory](../design/architecture.md#claude-launch-directory), in a tmux window with the session's [name](../design/architecture.md#session-names) and the option of its [launch mode](configuration.md#launch-modes).                         |
| Window placement          | A new window goes before the first window, in index order, whose name sorts after it, or after the last window. Existing windows are never moved or renumbered.                                                                                                                                                                                            |
| Claude prompt             | Watches each launched Claude pane for up to 60 seconds for Claude's development-channels warning ("Loading development channels"). When the warning names exactly the `coordination-kit` server and has the local-development option selected, sends Enter to confirm it.                                                                                  |
| Claude group and checkout | With Remote Control on, verifies the [group](../design/architecture.md#session-groups) of each launched session, reconnects it when needed and reports `group`. A session launched in the workspace root then moves to its [checkout](../design/architecture.md#claude-launch-directory). One that does not arrive is blocked with `checkout-not-reached`. |
| Codex thread              | Gives each launched or kept thread the session's [name](../design/architecture.md#codex-thread-names), and reports `nameStatus`: `set`, `unchanged`, or `failed` with `nameReason`.                                                                                                                                                                        |
| Instructions              | Sends each launched session its [startup instructions](../design/architecture.md#startup-instructions) once it is verified. Also tells the live sessions of the selected crews when their crew's other sessions changed.                                                                                                                                   |

Each entry of `sessions` has `name`, `crew`, `harness`, `state`, and `created`,
which is `true` when the launch began a new Claude, Pi or Vibe conversation. Its
`action` is `launch-requested`, `preserved`, `markers-repaired`, or `continued`
for a Claude session that an earlier `start` left before its checkout.

### Trust

`--trust PATH` says that the user agreed that the harnesses of the selected sessions trust PATH, with any
skills and plugins in it. When Claude, Codex
or Pi does not trust a directory that `--trust` did not name, `start` asks on
stderr when stdin and stderr are a terminal. One question for each harness lists the
directories of its selected sessions, for Codex only those that it does not trust, and only `y` or `yes` agrees. Without a terminal the
session is not started and `directory-not-trusted` gives the command to run once
the user agrees. A PATH that no selected session uses is a usage error. Vibe and Pi Roam
ask nothing, so they take no `--trust`. See the
[decision](../design/architecture.md#directory-trust).

### Prompts and report

Workspace Kit answers only the development-channels warning and, with the user's
yes, the directory-trust prompt. A launched Claude session is blocked when the
pane shows any other prompt, when the pane is unavailable, or when the warning does not
appear, or is still shown, after 60 seconds.

A Pi session is blocked when it does not
[prove itself](../design/architecture.md#pi-sessions) within 30 seconds. A Vibe session is live only when its
[hook](../guides/operations.md#configure-mistral-vibes-identity-hooks) has proven
it. It gets no wake, so its orientation names `coordination-kit msg inbox`.

`runner` has the `action` `kept`, `started` or `blocked`, the last with a
`reason`, or is `null` when `start` left the runner alone.

For Pi Roam sessions it first starts the workspace's
[Pi Roam server](configuration.md#pi-roam-server) unless it runs. The sessions
have no `pane`. A created or restored one is live once the server reports it, and
an archived one is restored.

## regroup

```text
workspace-kit regroup [ADDRESS...] [--session NAME]... [--harness HARNESS]|--all [--when-idle] [--root DIR]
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

When a session is `scheduled`, `detachedOutput` names the file with the output of
the detached process, as for [`stop`](#stop). Without the installed CLI the session
is `failed`.

`regroup` exits 1 when a session is `skipped` or `failed`, or its startup
instructions were not sent. It holds the same
lock as `start` and `stop`. Each of the three waits up to 10 seconds for another
and then fails. With `--when-idle` it waits without the lock.

## stop

```text
workspace-kit stop [ADDRESS...] [--session NAME]... [--harness HARNESS]|--all [--now] [--root DIR]
```

Ends the selected sessions at the same time, in at most about a minute and a half
with the default [`stopTimeoutSeconds`](configuration.md#stoptimeoutseconds).
[Stopping a session](../design/architecture.md#stopping-a-session) describes the
steps and their limits. The sessions stay in their crews, and the next `start` resumes their
conversations. No model turn is needed, so it works without quota.

`--all` pauses wakes first, and after the sessions stops the runner when the
workspace manages it, which waits until every app is idle. Otherwise `runner` and
`wakes` are `null`.

When the selection includes the session that runs the command, a detached process
in the tmux server does the whole stop, so that it outlives the turn. Every
`state` is then `scheduled`, and [`status`](#status) shows the outcome.
`detachedOutput` names the private file that gets the output of that process,
`.workspace-kit/detached-output.log`. Each detached command replaces it. Nothing is
scheduled, and the command fails, when the CLI that the process would run,
`node_modules/@andornaut/workspace-kit/dist/cli.js` in the root, is missing. [`start`](#start)
names the same file when it schedules the regroup of a busy session.

| Field         | Value                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------- |
| `state`       | `stopped`, `scheduled`, or `blocked` with a `reason`                                     |
| `action`      | `already-stopped` when the session did not run                                           |
| `endedBy`     | The step that ended the client: `exit`, `sigterm` or `sigkill`, or `archive` for Pi Roam |
| `interrupted` | `true` when a turn still ran and was interrupted                                         |
| `draftLost`   | `true` when Claude's prompt held text that was not submitted                             |
| `itemsFree`   | For a stopped Codex session, when others can take its work items: within 90 seconds      |

A session with several processes, or with one that cannot be read, is `blocked`,
and gets no key and no signal. The `action` of `runner` is `stopped`, `already-stopped`, or
`blocked` with Delivery Kit's `reason`.

## restart

```text
workspace-kit restart [ADDRESS...] [--session NAME]... [--harness HARNESS]|--all [--now] [--root DIR]
```

Stops the selected sessions as [`stop`](#stop) does, and then starts the same ones
as [`start`](#start) does. Their conversations continue with the installed kits and
the current settings. A selected session that does not run is started too. A
selection that matches no session does nothing and exits 0.

`--all` also restarts the runner when the workspace manages it, and pauses wakes
in between. When the selection includes the session that runs the command, a
detached process does the whole restart after that session's turn. Every `state`
is then `scheduled`, and [`status`](#status) shows the outcome. `detachedOutput`
names the file with its output, as for [`stop`](#stop).

The report is that of `start`. Its sessions also have `endedBy`, `interrupted` and
`draftLost` of [`stop`](#stop). A session that did not stop is `blocked` and still
runs. When a directory is not trusted, the problem names the `start` command to
run once the user agrees.

## rebind

```text
workspace-kit rebind --pane %ID [--root DIR]
```

Reconciles a Codex thread change in one verified managed pane. `start` installs a
pane-local title event hook and invokes the same command for the initial attach.

A fresh unnamed thread must expose the full UUID and matching truncated ID in
its pane title. The command checks the exact pane, session, process,
control socket, checkout and recorded reset lineage, then calls Coordination
Kit's `session rebind`. Coordination Kit owns native verification and the binding
change. Workspace Kit repairs the pane markers and thread name, sends the new
thread the session's startup instructions and sets
`@codex_thread_short` to the final 12 hexadecimal digits of the verified ID.
The option is empty when the current ID is unknown. A tmux title format should also
hide the option for a dead pane (`#{?pane_dead,,#{@codex_thread_short}}`) because
a process can die without emitting a final title. Coordination Kit retains at most
16 prior reset IDs. If the original resume ID falls outside that lineage, the
command refuses further changes in that frontend. Exit it at an idle boundary
and resume the current ID with `start --session NAME`. The hook keeps other local
hook entries and reports a conflict if installation would shadow an inherited
hook. A hook failure appears in the `start` report while the frontend and other
selected launches continue. `status` reads these facts without rebinding.

The report has `pane` and a `state`. `verified` and `rebound` add `session`, `crew`,
`conversation`, `groupingStatus` and any `orientation`.

| `state`      | Meaning                                                  | Exit |
| ------------ | -------------------------------------------------------- | ---- |
| `unmanaged`  | The pane is not a managed Codex pane of the workspace    | 0    |
| `unverified` | The pane, its process or the new thread was not verified | 1    |
| `verified`   | The pane runs the session's recorded thread              | 0    |
| `rebound`    | Coordination Kit recorded the thread that the pane runs  | 0    |

## help

```text
workspace-kit help [COMMAND]
```

Prints the help of `COMMAND`, the same text as `workspace-kit COMMAND --help`,
or without `COMMAND` the top-level help, and exits 0. An unknown `COMMAND` is a
usage error.

## version

```text
workspace-kit --version [--format json]
```

Prints the package version and exits 0. `--format json` prints
`{"schema": 1, "version", "distSha256"}`, where `distSha256` is the SHA-256 of
the running CLI file, as in the other kits.
