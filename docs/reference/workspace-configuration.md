# Workspace configuration

Declare `apps` or a standalone `project` in `coordination-kit.json`.
App membership determines each registered role's launch root.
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
checkout. Configure the app's bus owner and set its `delivery.startup` value to
`coordinator`. Use `external` or omit the entry for lanes managed elsewhere.
Omit `delivery` entirely for a sessions-only workspace.

Workspace Kit's adapter forwards to the installed Delivery Kit adapter. To use
that entry point, set `path` in `delivery-adapter.json` to
`node_modules/@andornaut/workspace-kit/scripts/delivery-adapter.mjs`. See
[Delivery Kit's adapter configuration](https://github.com/andornaut/delivery-kit/blob/v13.0.0/docs/reference/configuration.md#optional-coordinated-adapter).

## Compatibility

Package peers are Coordination Kit `>=18.0.0 <19.0.0` and optional Delivery Kit
`>=13.0.0 <14.0.0`. Role tooling checks the installed Coordination Kit CLI and
registry export. Qualify the exact package set before upgrading.
