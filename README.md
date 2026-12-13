# Workspace Kit

Workspace Kit plans and starts registered agent sessions for one or more apps.
[Games Workspace](https://github.com/andornaut/games-workspace) is one instance.
The workspace keeps shared role bindings, settings, and policies. Each app owns
its policies, build, and delivery configuration. The CLI requires Node.js
24.24 or later.

## Install in a workspace

1. Install exact Coordination Kit and Workspace Kit archives at the workspace
   root. For sessions only, omit `deliveryStartup`. A single app can use its
   own checkout as the root and register the app at `.`.
2. Create the workspace configuration and bind its roles using the
   [Coordination Kit setup guide](https://github.com/andornaut/coordination-kit/blob/v16.1.0/docs/guides/getting-started.md#set-up-an-app-workspace).
3. For workspace-owned runner startup, install the exact Delivery Kit archive
   in the workspace and each managed app checkout. Configure the app's bus owner
   and set its `deliveryStartup` value to `coordinator`. Omit it or use
   `external` for lanes managed elsewhere.

```sh
npm install --save-dev \
  https://github.com/andornaut/coordination-kit/releases/download/v16.1.0/coordination-kit-16.1.0.tgz \
  https://github.com/andornaut/workspace-kit/releases/download/v0.6.0/workspace-kit-0.6.0.tgz
npx --no-install workspace-kit plan --root .
npx --no-install workspace-kit check --root .
```

Package peers are Coordination Kit `>=13.2.1 <17` and optional Delivery Kit
`>=11.7.0 <13`. Role tooling checks the installed Coordination Kit CLI and
registry export. Tested delivery pairs include Coordination Kit 15.0.0 and
16.0.0 each with Delivery Kit 12.2.0, Coordination Kit 14.4.0 with Delivery
Kit 12.0.0, and Coordination Kit 13.7.0 with Delivery Kit 11.7.0. Qualify the
exact package set before upgrading. See the
[Delivery Kit upgrade guide](https://github.com/andornaut/delivery-kit/blob/v12.2.0/docs/guides/upgrading.md).

Use `--role ROLE` to narrow a command. `brief` and `resume` require explicit
roles. `start` resumes sessions and starts missing runners for selected app
owners. Codex uses the configured control socket. If a resumed frontend appears
after the startup check, verify its binding and run
`npx --no-install workspace-kit brief --dispatch --role ROLE --root .`.
The Coordination Kit send receipt supplies `senderVerification`, message state,
and wake outcome.

`plan` and `check` report installed kit versions, peer ranges, the configured
adapter, and delivery lane scope. For selected workspace-owned lanes, Delivery
Kit status supplies runner identity and idle and drained state.

## Workspace configuration

App membership in Coordination Kit determines each registered role's launch
root. Use the public address for `--role` when defined. The stored ID identifies
panes and checkpoints.
Optional `roles.json` defines startup briefs and maps role IDs to shared
contracts through `roleTypes`. Configure names and runner startup in
`workspace-kit.json`. This example delegates runner startup for one app.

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
  to prefix the window name in the next remote title. Set `claudeModel` and
  `claudeChannel` under `sessions` as needed.
- Delivery startup inherits the caller's SSH agent. Set `deliverySshAgent`
  to `checkout` to clear the inherited socket.
- To use the Workspace Kit adapter, set `path` in the workspace's
  `delivery-adapter.json` to
  `node_modules/@andornaut/workspace-kit/scripts/delivery-adapter.mjs`.

Host integrations use the `/sessions` and `/start` exports. Projects upgrading
from selected admission use the configured adapter executable.

## Stop and restart a workspace

Use `workspace-kit stop --root .` before a reboot or to stop coordinated
activity. Install Coordination Kit 16.1 or later on the workspace, wake
publishers, and Claude channels, with the same workspace state directory.

`stop` pauses automatic wakes and asks Delivery Kit to drain and stop each
workspace-managed runner. It requests a normal exit from each verified
frontend on the role's effective harness. Registered IDs, queued input,
recorded questions, and delivery controls are preserved. Known pending
prompts stay open. If an exit fails, the report identifies the exact pane
and conversation so you can check its client and retry.

A verified full `workspace-kit start --root .` resumes automatic wakes.
Selected-role starts and failed starts keep the wake pause in place.

## Upgrade during planned downtime

1. Record pins, bindings, pending decisions, holds, delivery controls, schedules,
   and cursors. For a shared adapter selector update, drain every runner using
   that selector before switching it. For an app-only update, drain that app's
   lane.
2. Park affected workspace writers. For each affected lane, use the installed
   Delivery Kit's `runner stop --app ID` from the workspace. Verify the resident
   exited, both locks are free, and admitted gates, CI watches, and reporting
   have drained.
3. For selected state, use the matching offline reader and preserve historical
   verification and export access. Clear retired pins only during a qualified
   migration. Session, startup, and adapter commands refuse
   `app-coordinator-admission.json`, `workspace-kit-admission.json`, and
   `delivery-kit-admission.json` under `.coordination-kit/`.
4. Apply the exact qualified package set and configuration. For App Coordinator
   upgrades, rename `app-coordinator.json` to `workspace-kit.json` and update
   CLI calls and imports. Verify versions and recorded state before restarting.
5. Resume the recorded bindings. Use `workspace-kit start` for managed lanes and
   the existing supervisor for external lanes. Verify runner identities,
   singleton locks, controls, and cursors. Verify the next scheduled receipt.

## Check the package

```sh
make check
npm pack --ignore-scripts
```
