# Workspace configuration

Declare `apps` or a standalone `project` in `coordination-kit.json`.
Workspace Kit takes roles from `coordination-kit role list` and delivery apps
from the `delivery.startup` keys in `workspace-kit.json`.
Command arguments take an `APP` address for all of the app's roles or an
`APP/ROLE` address for one role. Use the registered role address for
`sessions.windows`, panes, and checkpoints. Optional `roles.json` defines startup briefs and maps role IDs to
shared contracts through `roleTypes`.

## Workspace Kit settings

Set names and startup policy in `workspace-kit.json`. This example delegates
runner startup for one app.

```json
{
  "schema": 1,
  "sessions": {
    "namespace": "example",
    "windows": { "maintainer": "editor" }
  },
  "delivery": {
    "startup": { "example": "coordinator" },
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

Host integrations use the `@andornaut/workspace-kit/sessions` and
`@andornaut/workspace-kit/start` exports.

## Delegated runner startup

Each key of `delivery.startup` is a delivery app. It must name an app in
`coordination-kit role list`. Set the value to `coordinator` for a runner
that Workspace Kit starts and stops, or `external` for a runner managed
elsewhere. A workspace without `delivery` settings has no delivery apps and starts no runners.

Workspace Kit requires Delivery Kit, and Delivery Kit requires Coordination
Kit. Install the exact Delivery Kit archive at the workspace root, beside
Coordination Kit. App checkouts do not need it. `check` reports a missing
install as an issue.
Workspace Kit runs that install once per app, addressing the app by name. It
passes no paths and no Delivery Kit or Coordination Kit environment variables.
Delivery Kit resolves the app's checkout through Coordination Kit and refuses
an app without one. A missing install fails each Delivery Kit call.

| Command | Delivery Kit call                                                      |
| ------- | ---------------------------------------------------------------------- |
| `check` | `check APP --root ROOT` and, for selected `coordinator` apps, `status` |
| `start` | `status APP --root ROOT`, then `start APP --root ROOT`                 |
| `stop`  | `stop APP --root ROOT`                                                 |

`ROOT` is the workspace root from `role list`. `start` adds one
`--notify ADDRESS` for each entry of `delivery.notify` (default `[]`). Each
entry must be an app or role address in `role list`. Without entries the
runner messages the app's default role.

Delivery Kit owns runner state and obtains its location from Coordination
Kit: the workspace's per-app state folder (`var/apps/APP/bus`, ignored) in a
shared workspace, or `.delivery-kit/` in a standalone project's checkout.
Workspace Kit passes nothing for state. Configuration stays tracked:
`delivery-kit.json` in the app's repository, and `coordination-kit.json` and
`workspace-kit.json` in the workspace repository.

`check` reports `delivery.check` as a list with `{appId, ok, problems}` per
app, or `{app, error}` when the call fails. Any app that is not ok is an
issue. `stop` keeps Delivery Kit's default drain timeout and waits up to
1080 seconds for the command.

`stop` and an unscoped `start` manage every `coordinator` app. With
addresses, `start` and `check` select only the delivery apps of the selected
roles. `start --no-brief` starts no runners.

## Coordination Kit interface

Coordination Kit owns identity and wake delivery. Workspace Kit owns
processes: tmux, launching and stopping frontends, briefs, and Delivery Kit
runner startup. A question that needs a conversation ID is Coordination Kit's,
and one that needs a process or pane is Workspace Kit's.

Workspace Kit runs the workspace's installed Coordination Kit CLI with
`--root` set to the workspace and without the caller's native session IDs, so
Coordination Kit treats it as the reserved `operator` identity. Workspace Kit
imports no Coordination Kit modules and reads none of its files.

| Command                                    | Workspace Kit uses                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `role list`                                | Revision, workspace root, state directory, Codex control socket, and each role's app, role, harness, conversations and paths                                                               |
| `role check [ADDRESS...]`                  | The identity part of `check`, and the guard before each launch by `start` and each `brief --send`: the role is bound, its conversation exists on its harness, and the Codex socket answers |
| `question list --state pending`            | Roles whose frontends `stop` must leave open                                                                                                                                               |
| `wake status`, `wake pause`, `wake resume` | The workspace wake pause around `stop` and a full `start`                                                                                                                                  |
| `msg send`                                 | Startup briefs for launched sessions and `brief --send`                                                                                                                                    |
| `wake channel`                             | The MCP channel server in each Claude frontend's launch configuration                                                                                                                      |

`start`, `stop` and the session commands read `role list` again before each
change and refuse when its revision has changed. Checkpoints and Workspace Kit
locks live under the reported state directory. Workspace Kit does not use the
role list `apps`. A named role (non-null `role`) gets the default window name
`app_<app>_<address>`, and the role of a single-role app, such as a kit
or the workspace role, gets `role_<address>`. Slashes in the address become
underscores, and `sessions.windows` overrides either name.

## Compatibility

Package peers are Coordination Kit `>=19.0.0 <20.0.0` and Delivery Kit
`>=14.0.0 <15.0.0`. Role tooling checks the installed Coordination Kit CLI, and `check` reports
a missing Delivery Kit.
Qualify the exact package set before upgrading.
