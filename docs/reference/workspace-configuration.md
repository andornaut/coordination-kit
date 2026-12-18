# Workspace configuration

Declare each app under `apps` in `coordination-kit.json`; a standalone project
is one app at `.`. Workspace Kit takes roles from `coordination-kit role list`. Command arguments
take an `APP` address for all of the app's roles or an `APP/ROLE` address for
one role. Use the registered role address for panes and checkpoints.

## Workspace Kit settings

`workspace-kit.json` at the workspace root holds all Workspace Kit
configuration. Every command reads it, and a missing file exits 3. This
example names the tmux sessions `claude-games` and `codex-games`, launches
Claude with Remote Control titles such as `games: ada-tech`, and lets Workspace
Kit start and stop the workspace's Delivery Kit runner.

```json
{
  "schema": 3,
  "tmux": { "namespace": "games" },
  "claude": {
    "remoteControl": true,
    "remoteControlTitlePrefix": "games"
  },
  "delivery": {
    "managed": true,
    "notify": ["games-workspace"]
  }
}
```

`schema` must be 3. Every other key is optional. An unknown key at the top
level, in `tmux`, in `claude` or in `delivery` is refused.

| Key                               | Default                   | Meaning                                                                         |
| --------------------------------- | ------------------------- | ------------------------------------------------------------------------------- |
| `tmux.namespace`                  | The root's directory name | The tmux session suffix: `claude-NAMESPACE` and `codex-NAMESPACE`.              |
| `claude.remoteControl`            | `true`                    | Launch Claude with `--remote-control`. Codex is unaffected.                     |
| `claude.remoteControlTitlePrefix` | None                      | Prefix of the Remote Control title on the next launch.                          |
| `delivery.managed`                | `false`                   | `true` when Workspace Kit starts and stops the workspace's Delivery Kit runner. |
| `delivery.notify`                 | `[]`                      | Extra app or role addresses for runner reports, one `--notify` each.            |

`tmux.namespace` must be a valid tmux name: a letter or digit followed by
letters, digits, hyphens or underscores. Any other character, including `.`,
is a settings error, which `check` reports.
Without `tmux.namespace`, Workspace Kit takes the root's directory name and
replaces every other character with a hyphen, so `my.app` becomes `my-app`. It
uses `workspace` when the result does not start with a letter or digit.
Session names come from `coordination-kit.json`; see
[Session names](#session-names).

`claude.remoteControl` adds `--remote-control NAME` to each Claude launch, with
the title described under [Session names](#session-names). A live Claude
frontend must match it; see [Remote configuration](#remote-configuration).
While it is on, each Claude session in the `status` and `brief` reports
carries `remoteControl: true`, and `remoteControlTitle` when a title prefix is
set. Codex sessions carry neither.
`claude.remoteControlTitlePrefix` starts with a letter or digit and contains
only letters, digits, dots, hyphens and underscores.
Codex Remote Control is a property of the Codex app-server daemon, which serves
every Codex role. Workspace Kit does not enable or disable it; manage it on the
daemon, for example with `codex app-server daemon enable-remote-control`.
Workspace Kit does not choose the Claude model. Set it in Claude's own settings
or with `/model`.

A schema 2 file, or any `sessions` key, is a settings error that names the
schema 3 place of each old key.

The Delivery Kit runner always starts without `SSH_AUTH_SOCK`; see
[Delegated runner startup](#delegated-runner-startup). A `delivery.sshAgent`
key is a settings error that asks you to delete it.

Workspace Kit takes no brief text from `workspace-kit.json`; see
[Startup briefs](#startup-briefs). A `briefs` key is a settings error that asks
you to delete it.

Each Claude frontend receives wakes through an MCP server named
`coordination-kit`, which runs `coordination-kit wake channel`. The channel
takes its role from the Claude session that starts it.
Workspace Kit writes its launch configuration under `.workspace-kit/`.

Workspace Kit is a CLI only: the package exports no modules.

### Remote configuration

A live frontend matches its remote configuration when its command line has the
remote option its launch would give it:

| Harness | Matches when                                                                                                          |
| ------- | --------------------------------------------------------------------------------------------------------------------- |
| Claude  | `claude.remoteControl` is `false`, or it is `true` and the frontend runs with `--remote-control`.                     |
| Codex   | The frontend runs with `--remote unix://SOCKET`, where `SOCKET` is the Codex control socket that `role list` reports. |

Workspace Kit keeps a live frontend that does not match and never restarts it:

- `status` and `brief` add the problem
  `ROLE: live frontend lacks matching remote configuration; preserved`.
- `start` reports the role as blocked with that reason, and a full `start`
  keeps the wake pause.
- `brief --send` reports the brief as `not-sent`.

To apply the setting, exit the session with `workspace-kit stop ADDRESS`, then
run `workspace-kit start ADDRESS`. The match covers the command line only; the
Remote Control connection itself needs the caller's own verification.

## Session names

A role's session name comes from its app's short name, the `short` of the app
in `coordination-kit.json`, which defaults to the app ID and which `role list`
reports. A role of an app with named roles is named `<short>-<role>`, such as
`ada-tech`, and the role of a single-role app, such as a kit or the workspace
role, is named `<short>`, such as `workspace-kit`. Set `short` for an app
whose ID should not name its sessions:

```json
{
  "schema": 2,
  "briefRoot": "docs/roles",
  "apps": {
    "ada-the-navigator": {
      "path": "../ada-the-navigator",
      "short": "ada",
      "roles": ["art", "gameplay", "tech"],
      "defaultRole": "tech"
    }
  }
}
```

The name is the role's tmux window in `claude-NAMESPACE` or
`codex-NAMESPACE`, its Claude `--name`, its Claude Remote Control title
(`PREFIX: NAME` with `claude.remoteControlTitlePrefix`, else the name)
and its Codex thread name. `check` reports two selected roles whose names
collide in one tmux session. `start` places a new window at its alphabetical
place; see [Start and recover sessions](../guides/session-operations.md#start-and-recover-sessions).

### Codex thread names

`start` gives the thread of each selected Codex role that it launches or keeps
live the role's session name. It runs `codex app-server proxy --sock SOCKET`
with the control socket that `role list` reports, upgrades the connection to a
WebSocket, sends `initialize` and the `initialized` notification, reads the
thread with `thread/read` and sends `thread/name/set` only when the thread has
another name. Each such role's result reports `nameStatus`: `set`, `unchanged`,
or `failed` with `nameReason`. A failure never blocks the launch: `start` adds
`ROLE: Codex thread name not set: REASON` to its `problems` and exits 1.

## Startup briefs

`start` writes a startup brief for each role it launches and sends it to the
new session after verifying the exact live binding; `brief` writes it, and
`brief --send` sends it to a verified live session. Both send only to a
frontend that matches its [remote configuration](#remote-configuration), so a
Claude session launched while `claude.remoteControl` is `false` receives its
brief without Remote Control.

`brief --send` is all or nothing across the selected roles. When its report
lists any problem, such as a blocked session, a missing worktree or working
directory, or a live frontend without its remote configuration, it sends no
brief: every selected role reports its orientation as `not-sent`, and the
command exits 1. Fix the problem, or select only the ready roles, and run it
again. A role that fails `coordination-kit role check` blocks only itself.

Workspace Kit writes each brief to `.workspace-kit/session-briefs/<conversation>-<hash>.md`. A brief
carries only live facts:

- the role, its harness, its conversation and the registry revision;
- the exact Coordination Kit command, `node 'CLI' --root 'ROOT'`;
- the role's checkpoint, relative to the workspace root, its working directory
  and its worktree;
- for a held handoff target, the instruction to preserve the hold, and for a
  fresh target with no registered conversation, the `join` to run first.

A brief lists no other roles; a session reads them from
`coordination-kit role list`.

After these facts, the brief adds the app brief verbatim under the heading
`## App brief: PATH`, then the role's own brief verbatim under
`## Role brief: PATH`, with `PATH` relative to the workspace root when it lies
below it. Each section appears only when `role list` reports its file.

Coordination Kit resolves both from the app's brief root, the directory that
`briefRoot` in `coordination-kit.json` names, relative to the root. An app's
own `briefRoot` overrides the top-level one. In the brief root:

- `<app id>.md` is the optional app brief, which applies to every role of the
  app. `role list` reports it as the app's `brief`.
- `<role>.md` is the brief of each role that the app declares in `roles`.
  `role list` reports it as the role's `brief`, which is `null` for the role of
  an app without declared roles.

`role list` reports `null` for a missing file, and the brief then omits that
section. `check` fails with Coordination Kit's `brief-root-missing`,
`brief-missing` or `brief-name-conflict` finding for a declared role without
its brief. An app without declared roles needs no brief. A reported file that
cannot be read fails the brief. See Coordination Kit's
[role briefs](https://github.com/andornaut/coordination-kit/blob/v20.3.2/docs/reference/configuration.md#role-briefs).

The text of a brief identifies it: a changed fact produces a new brief and a
new orientation message.

## Role worktrees

Coordination Kit derives each role's worktree from its configuration:
`<app dir>/.worktrees/<role>`, where `<app dir>` is the app's `path`, and
`<app dir>/.worktrees/default` for a single-role app. `role list` reports it
as `worktree`, and the session runs in its `cwd`, which is the worktree or, for
an app below its checkout's root, the app's directory inside it. Coordination
Kit never creates a worktree.

Just before it launches a role, `start` creates its missing worktree with Git
in the app's primary checkout, the app's `path` in `role list`. The branch is
named after the role, `default` for a single-role app:

- When the local branch exists, `git -C APP worktree add PATH BRANCH`.
- Otherwise, a new branch from `main`:
  `git -C APP worktree add -b BRANCH PATH main`.

`start` never moves, resets or modifies an existing worktree or branch. It
reports the role as blocked, without launching it, when the path exists but is
not a registered worktree of that repository, when the branch is checked out in
another worktree, or when Git fails. A role whose worktree `start` created
reports `worktree` as `{"action": "created", "path", "branch"}`, with
`"from": "main"` when it also created the branch. `check` and `status` only
report a missing worktree.

## Delegated runner startup

A workspace has one Delivery Kit runner, which schedules every delivery app.
Delivery Kit decides which apps deliver: the `role list` apps whose checkout
has a `delivery-kit.json`. Set `delivery.managed` to `true` for a runner
that Workspace Kit starts and stops, or leave it `false` for a runner managed
elsewhere.

Workspace Kit requires Delivery Kit, and Delivery Kit requires Coordination
Kit. Install the exact Delivery Kit archive at the workspace root, beside
Coordination Kit. App checkouts do not need it. Workspace Kit runs that install
with `--root ROOT` and removes `DELIVERY_KIT_ROOT`, `COORDINATION_KIT_ROOT`,
`SSH_AUTH_SOCK` and the caller's native session IDs from its environment, so
the runner's pushes use the repository's SSH configuration, such as a key or an
`IdentityAgent` in the SSH config. A missing install fails each call, and
`check` reports it as a problem.

| Command                                         | Delivery Kit call                                        |
| ----------------------------------------------- | -------------------------------------------------------- |
| `check` unless `delivery.managed` is `false`    | `check --root ROOT`                                      |
| `status`                                        | `status --root ROOT`                                     |
| `start` without ADDRESS                         | `status --root ROOT`, then `start --root ROOT` if needed |
| `stop` without ADDRESS                          | `stop --root ROOT`                                       |
| `start ADDRESS`, `start --held`, `stop ADDRESS` | None                                                     |

`ROOT` is the workspace root. `start` and `stop` only
manage the runner when `delivery.managed` is `true`. `start` adds one
`--notify ADDRESS` for each entry of `delivery.notify` (default `[]`). Each
entry must be an app or role address in `role list`. The runner always
messages each app's default role. Without entries `start` passes no
`--notify`, and Delivery Kit reuses the addresses the last runner recorded;
it cannot start a runner with none. `status` reports the running runner's
addresses. `start` keeps a verified running runner and reports a single
`runner` entry (`kept`, `started` or `blocked`), or `null` when it left the
runner alone. When Delivery Kit refuses `start` (exit 3) because a runner
already holds the root's locks, `start` reports `blocked` with that reason.
Delivery Kit starts nothing while its root check reports a problem, and
`start` reports `blocked` with the problems Delivery Kit prints. `stop` reports `stopped`, `already-stopped` or
`blocked`, keeps Delivery Kit's default 900-second wait for every app to be
idle and waits up to 1080 seconds for the command.

`check` reports `delivery` as `managed` and `check` (Delivery Kit's check
output, `{error}` when the call fails, or `null` when `delivery.managed` is
`false`, since Delivery Kit reports a root with no delivery app as a problem).
A failed call or a check that is not ok is a problem. Delivery Kit exits 0 or
1 with a check report, or 1 without one on a runtime error, which is reported
as `{error}`. `status` reports
`delivery` as `managed`, `runner` and each app's last `outcome`. `runner` has
`status`, `runnerLockHeld`, `loopLockHeld`, `idle`, `notify` (the runner's
`--notify` addresses, or `null` unless its identity is current),
`identityStatus` and `deliveryKitVersion` (the attested resident version, or
`null`). When the Delivery Kit status call fails, `runner` is
`{"status": "unavailable", "reason": REASON}` and `status` adds the problem
`delivery-kit status unavailable: REASON`. A blocked `stop` names the Delivery
Kit failure in its `reason`.

## State and configuration

Each kit keeps its configuration in `<root>/<kit>.json` and its state in
`<root>/.<kit>/`, where the root is the workspace root from `role list`.
Workspace Kit keeps its locks, briefs and frontend configurations in
`.workspace-kit/`. Delivery Kit keeps its runner locks and each app's bus in
`.delivery-kit/`, and Workspace Kit passes nothing for it. Checkpoints stay in
Coordination Kit's state. Ignore the state folders in Git. Configuration stays
tracked: `delivery-kit.json` in each app's repository, and
`coordination-kit.json` and `workspace-kit.json` in the workspace repository.

## Coordination Kit interface

Coordination Kit owns identity and wake delivery. Workspace Kit owns
processes: tmux, launching and stopping frontends, briefs, and Delivery Kit
runner startup. A question that needs a conversation ID is Coordination Kit's,
and one that needs a process or pane is Workspace Kit's.

Workspace Kit runs the workspace's installed Coordination Kit CLI with
`--root` set to the workspace and without the caller's native session IDs, so
Coordination Kit treats it as the reserved `operator` identity. Workspace Kit
imports no Coordination Kit modules and reads none of its files.

| Command                                    | Workspace Kit uses                                                                                                                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role list`                                | Revision, workspace root, state directory, Codex control socket, each app's path, short name and brief, and each role's app, short name, role, harness, conversations, worktree, `cwd` and brief                |
| `check`                                    | Part of `check`: each app's work files and documentation                                                                                                                                                        |
| `role check [ADDRESS...]`                  | The identity part of `status`, and the guard before each launch by `start` and each `brief --send`: the role is bound, its conversation exists on its harness, the Codex socket answers and the worktree exists |
| `question list --state pending`            | Roles whose frontends `stop` must leave open                                                                                                                                                                    |
| `wake status`, `wake pause`, `wake resume` | The wake pause in `status`, and around `stop` and a full `start`                                                                                                                                                |
| `status --format json --since NOW`         | Each selected role's pending questions, active holds and unread messages in `status`                                                                                                                            |
| `msg send --key KEY`                       | Startup briefs for launched sessions and `brief --send`, keyed so a retry returns the stored original                                                                                                           |
| `wake channel`                             | The MCP channel server in each Claude frontend's launch configuration                                                                                                                                           |

`start`, `stop`, `status` and `brief` read `role list` again before each
change and refuse when its revision has changed. Checkpoints live under the
reported state directory, and Workspace Kit locks and briefs under
`<root>/.workspace-kit/`. Session names and role worktrees come from
`role list`; see [Session names](#session-names) and
[Role worktrees](#role-worktrees).

### Coordination counts

`status` runs `coordination-kit status --format json --since NOW` once for the
workspace. `--since` drops closed work items and history, which Workspace Kit
does not read; it does not limit the store sections below. The report's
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
unavailable, `status` is `unavailable` with a `reason`, every count is `null`, and the
report adds the problem `coordination-kit status unavailable: REASON`. A
partial report, which Coordination Kit prints with exit 1 when an app is
unavailable, still counts the store. The counts come from Coordination Kit's
records; Workspace Kit does not read prompts from panes.

## Compatibility

Package peers are Coordination Kit `>=20.3.2 <21.0.0` and Delivery Kit
`>=18.0.0 <19.0.0`. Workspace Kit finds each kit's CLI through the `bin` entry
of the package installed at the workspace root. It runs Coordination Kit only
inside the peer range, so commands and briefs fail with a missing or
out-of-range install. `check` reports a kit that is missing at the workspace
root or outside its peer range.

An install whose `package.json` exists but cannot be read, parsed or matched
to its package is unreadable, not missing. `check` reports its version in
`kits.installed` as `null`, lists it in `kits.unreadable` as
`PATH: REASON` and adds a problem such as
`Workspace Delivery Kit install unreadable: PATH: REASON`. Commands that run the kit,
`status` included, fail or report it with that reason.
Qualify the exact package set before changing it; see
[Change the package set](../guides/getting-started.md#change-the-package-set).
