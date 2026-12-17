# Workspace configuration

Declare `apps` or a standalone `project` in `coordination-kit.json`.
Workspace Kit takes roles from `coordination-kit role list` and delivery apps
from the `delivery.startup` keys in `workspace-kit.json`.
Command arguments take an `APP` address for all of the app's roles or an
`APP/ROLE` address for one role. Use the registered role address for
`sessions.windows`, panes, and checkpoints. Optional `roles.json` defines startup briefs and maps role IDs to
shared contracts through `roleTypes`.

## Workspace Kit settings

Set names and startup policy in `workspace-kit.json`. This example lets
Workspace Kit start and stop the workspace's Delivery Kit runner.

```json
{
  "schema": 1,
  "sessions": {
    "namespace": "example",
    "windows": { "maintainer": "editor" }
  },
  "delivery": {
    "startup": "coordinator",
    "sshAgent": "checkout",
    "notify": ["example/maintainer"]
  }
}
```

- Claude Remote Control defaults on. Set `sessions.claudeRemoteControlTitlePrefix`
  to prefix the title on the next launch. Set `claudeModel` and `claudeChannel`
  under `sessions` as needed.
- Delivery startup inherits the caller's SSH agent by default. Set
  `delivery.sshAgent` to `checkout` to clear the inherited socket.

Use schema 1 with nested delivery settings for new configurations. The reader
accepts flat `deliveryStartup`, `deliverySshAgent` and `deliveryNotify` during
the adoption window. Keep the flat fields on Workspace Kit 0.9.0. After
upgrading the reader, move them into `delivery` in one change. Removing the flat reader is a separate
release step after consumers migrate.

Workspace Kit is a CLI only: the package exports no modules.

## Delegated runner startup

A workspace has one Delivery Kit runner, which schedules every delivery app.
Delivery Kit decides which apps deliver: the `role list` apps whose checkout
has a `delivery-kit.json`. Set `delivery.startup` to `coordinator` for a
runner that Workspace Kit starts and stops, or `external` (the default) for a
runner managed elsewhere. A per-app map is refused.

Workspace Kit requires Delivery Kit, and Delivery Kit requires Coordination
Kit. Install the exact Delivery Kit archive at the workspace root, beside
Coordination Kit. App checkouts do not need it. Workspace Kit runs that install
with the workspace root and no Delivery Kit or Coordination Kit environment
variables. A missing install fails each call, and `check` reports it as an
issue.

| Command                                             | Delivery Kit call                                        |
| --------------------------------------------------- | -------------------------------------------------------- |
| `check`                                             | `check --root ROOT`                                      |
| `status`                                            | `status --root ROOT`                                     |
| `start` without ADDRESS                             | `status --root ROOT`, then `start --root ROOT` if needed |
| `stop` without ADDRESS                              | `stop --root ROOT`                                       |
| `start ADDRESS`, `start --no-brief`, `stop ADDRESS` | None                                                     |

`ROOT` is the workspace root. `start` and `stop` only
manage the runner when `delivery.startup` is `coordinator`. `start` adds one
`--notify ADDRESS` for each entry of `delivery.notify` (default `[]`). Each
entry must be an app or role address in `role list`. Without entries the
runner messages each app's default role. `start` keeps a verified running
runner and reports a single `runner` entry (`kept`, `started` or `blocked`),
or `null` when it left the runner alone. `stop` reports `stopped`,
`already-stopped` or `blocked`, keeps Delivery Kit's default drain timeout
and waits up to 1080 seconds for the command.

`check` reports `delivery` as `startup` and `check` (Delivery Kit's check
output, or `{error}` when the call fails). A failed call or a check that is not
ok is a problem. `status` reports `delivery` as `startup`, `runner` and each
app's last `outcome`.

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

| Command                                    | Workspace Kit uses                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role list`                                | Revision, workspace root, state directory, Codex control socket, and each role's app, role, harness, conversations and paths                                                                |
| `check`                                    | Part of `check`: each app's work files and documentation                                                                                                                                    |
| `role check [ADDRESS...]`                  | The identity part of `status`, and the guard before each launch by `start` and each `brief --send`: the role is bound, its conversation exists on its harness, and the Codex socket answers |
| `question list --state pending`            | Roles whose frontends `stop` must leave open                                                                                                                                                |
| `wake status`, `wake pause`, `wake resume` | The wake pause in `status`, and around `stop` and a full `start`                                                                                                                            |
| `msg send`                                 | Startup briefs for launched sessions and `brief --send`                                                                                                                                     |
| `wake channel`                             | The MCP channel server in each Claude frontend's launch configuration                                                                                                                       |

`start`, `stop`, `status` and `brief` read `role list` again before each
change and refuse when its revision has changed. Checkpoints and Workspace Kit
locks live under the reported state directory. Workspace Kit does not use the
role list `apps`. A named role (non-null `role`) gets the default window name
`app_<app>_<address>`, and the role of a single-role app, such as a kit
or the workspace role, gets `role_<address>`. Slashes in the address become
underscores, and `sessions.windows` overrides either name.

## Compatibility

Package peers are Coordination Kit `>=19.0.0 <20.0.0` and Delivery Kit
`>=14.0.0 <15.0.0`. Role tooling checks the installed Coordination Kit CLI, and `check` reports
a kit that is missing at the workspace root or outside its peer range.
Qualify the exact package set before upgrading.
