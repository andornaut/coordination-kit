# Workspace configuration

App membership in Coordination Kit determines each registered role's launch
root. Use the public address for `--role` when defined. The stored role ID
identifies panes and checkpoints. Optional `roles.json` defines startup briefs
and maps role IDs to shared contracts through `roleTypes`.

## Workspace Kit settings

Set names and startup policy in `workspace-kit.json`. This example delegates
runner startup for one app.

```json
{
  "sessions": {
    "namespace": "example",
    "windows": { "maintainer": "editor" }
  },
  "deliveryStartup": { "example": "coordinator" },
  "deliverySshAgent": "checkout"
}
```

- `sessions.roleAliases` maps aliases to registered role IDs that have no
  separate public address.
- Claude Remote Control defaults on. Set `sessions.claudeRemoteControlTitlePrefix`
  to prefix the title on the next launch. Set `claudeModel` and `claudeChannel`
  under `sessions` as needed.
- Delivery startup inherits the caller's SSH agent by default. Set
  `deliverySshAgent` to `checkout` to clear the inherited socket.

Host integrations use the `@andornaut/workspace-kit/sessions` and
`@andornaut/workspace-kit/start` exports.

## Delegated runner startup

Install the exact Delivery Kit archive in the workspace and each managed app
checkout. Configure the app's bus owner and set its `deliveryStartup` value to
`coordinator`. Use `external` or omit the entry for lanes managed elsewhere.
Omit `deliveryStartup` entirely for a sessions-only workspace.

Workspace Kit's adapter forwards to the installed Delivery Kit adapter. To use
that entry point, set `path` in `delivery-adapter.json` to
`node_modules/@andornaut/workspace-kit/scripts/delivery-adapter.mjs`. See
[Delivery Kit's adapter configuration](https://github.com/andornaut/delivery-kit/blob/v12.2.0/docs/reference/configuration.md#optional-coordinated-adapter).

## Compatibility

Package peers are Coordination Kit `>=13.2.1 <18` and optional Delivery Kit
`>=11.7.0 <13`. Role tooling checks the installed Coordination Kit CLI and
registry export. Qualify the exact package set before upgrading.

Use Delivery Kit 12.4.0 or later within the peer range for managed runners
with Coordination Kit 17. Delivery Kit 12.3.x supports earlier Coordination Kit majors.

Tested delivery pairs include Coordination Kit 17.0.0 with Delivery Kit
12.4.0, Coordination Kit 16.2.0 with Delivery Kit 12.3.0, Coordination Kit 15.0.0, 16.0.0, and 16.1.0 with Delivery Kit 12.2.0,
Coordination Kit 14.4.0 with Delivery Kit 12.0.0, and Coordination Kit 13.7.0
with Delivery Kit 11.7.0.
