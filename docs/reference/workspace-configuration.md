# Workspace configuration

Declare `apps` or a standalone `project` in `coordination-kit.json`.
Workspace Kit takes app IDs and paths from `coordination-kit role list`.
Use the registered role key for `--role`, `sessions.windows`, panes, and
checkpoints. Optional `roles.json` defines startup briefs and maps role IDs to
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
    "sshAgent": "checkout"
  }
}
```

- Claude Remote Control defaults on. Set `sessions.claudeRemoteControlTitlePrefix`
  to prefix the title on the next launch. Set `claudeModel` and `claudeChannel`
  under `sessions` as needed.
- Delivery startup inherits the caller's SSH agent by default. Set
  `delivery.sshAgent` to `checkout` to clear the inherited socket.

Use schema 1 with nested delivery settings for new configurations. The reader
accepts flat `deliveryStartup` and `deliverySshAgent` during the adoption window.
Keep the flat fields on Workspace Kit 0.9.0. After upgrading the reader, move
both into `delivery` in one change. Removing the flat reader is a separate
release step after consumers migrate.

Host integrations use the `@andornaut/workspace-kit/sessions` and
`@andornaut/workspace-kit/start` exports.

## Delegated runner startup

Install the exact Delivery Kit archive in the workspace and each managed app
checkout. Keep Delivery Kit's
[`delivery-workspace.json`](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/reference/configuration.md#workspace-configuration)
beside `coordination-kit.json` with the same app IDs and paths. Set the app's
`delivery.startup` value to `coordinator`. Use `external` or omit the entry
for lanes managed elsewhere. Omit `delivery` entirely for a sessions-only
workspace.

`stop` and an unscoped `start` manage every `coordinator` lane. With
`--role`, `start` and `check` select only the lanes of the apps the selected
roles belong to.

## Coordination Kit interface

Workspace Kit runs the workspace's installed Coordination Kit CLI with
`--root` set to the workspace and without the caller's native session IDs, so
Coordination Kit treats it as the reserved `operator` identity. Workspace Kit
imports no Coordination Kit modules and reads none of its files.

| Command                                    | Workspace Kit uses                                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `role list`                                | Revision, workspace root, state directory, app paths, Codex control socket, and each role's app, harness, conversations and paths |
| `question list --state pending`            | Roles whose frontends `stop` must leave open                                                                                      |
| `wake status`, `wake pause`, `wake resume` | The workspace wake pause around `stop` and a full `start`                                                                         |

`start`, `stop` and the session commands read `role list` again before each
change and refuse when its revision has changed. Checkpoints and Workspace Kit
locks live under the reported state directory. A role whose `app` is listed
in `apps` belongs to that app: membership selects its delivery lane and its
default window name, `app_<app>_<role>`. Kits and the workspace role use
`role_<role>` unless `sessions.windows` names them.

## Compatibility

Package peers are Coordination Kit `>=19.0.0 <20.0.0` and optional Delivery Kit
`>=14.0.0 <15.0.0`. Role tooling checks the installed Coordination Kit CLI.
Qualify the exact package set before upgrading.
