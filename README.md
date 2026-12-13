# Workspace Kit

Workspace Kit starts and inspects registered agent sessions across an
application workspace. It uses Coordination Kit for the registry, work,
messages, decisions, and handoffs. When a workspace delegates runner startup,
Workspace Kit reconciles those runners through Delivery Kit.

Each workspace keeps its own configuration, policies, schedules, and state.
Application repositories can use any implementation language. The coordinator
CLI requires Node.js 24.24 or later.

## Install in a workspace

Initialize the workspace and bind its roles with
[Coordination Kit](https://github.com/andornaut/coordination-kit). Install
Workspace Kit alongside the workspace's exact Coordination Kit archive.
The supported stable Coordination Kit versions are 13.2.1 through 14.x.
For coordinated delivery, install an exact Delivery Kit archive in the
workspace and in each app whose runner startup the workspace manages.
Delivery Kit 11.7.0 and later 11.x releases pair with Coordination Kit 13.x.
Delivery Kit 12 supports Coordination Kit 13.x and 14.x in ordinary app mode.
See the [Delivery Kit upgrade guide](https://github.com/andornaut/delivery-kit/blob/v12.0.0/docs/guides/upgrading.md#upgrading-to-120).

```sh
npm install --save-dev \
  https://github.com/andornaut/coordination-kit/releases/download/v14.1.0/coordination-kit-14.1.0.tgz \
  https://github.com/andornaut/workspace-kit/releases/download/v0.5.2/workspace-kit-0.5.2.tgz
npx --no-install workspace-kit plan --root .
npx --no-install workspace-kit check --root .
```

Use `--role ROLE` to inspect a subset. `brief` and `resume` require explicit
roles. `start` resumes registered sessions and starts missing runners for the lanes
declared in `deliveryStartup`. Existing runners stay in place. Startup
authority comes from the workspace adapter and app configuration. Codex
launches reuse the configured managed control socket.

A Coordination Kit send receipt supplies `senderVerification`, message state,
and wake outcome. Coordination Kit resolves sender attribution and controls the
recipient wake. If a resumed frontend appears after the startup check, verify
its live binding and run
`npx --no-install workspace-kit brief --dispatch --role ROLE --root .` from
the workspace.

## Workspace configuration

Coordination Kit supplies app membership and role bindings. Workspace Kit
uses exact role keys, including a single unqualified role assigned to an
app. A role listed under multiple apps needs an unambiguous launch root
before it can run. The optional `roles.json` supplies startup briefs keyed
by exact role ID. Use `roleTypes` to map IDs to shared contract entries.
Coordination Kit 13.3 and later can publish a new public role address. Use that
address for `--role` after publication. Existing pane bindings and checkpoints
continue to use the stored role, and aliases for the renamed role stop applying.

Optional `workspace-kit.json` settings select names and lifecycle ownership.

```json
{
  "sessions": {
    "namespace": "portfolio",
    "windows": { "editor": "docs-editor" }
  },
  "deliveryStartup": { "docs": "external", "portal": "coordinator" },
  "deliverySshAgent": "checkout"
}
```

- `sessions.roleAliases` maps CLI aliases to registered role IDs.
- `sessions.remoteControl` defaults to true for Claude. Set a Claude model or
  development channel explicitly with `claudeModel` or `claudeChannel`.
- Set `sessions.claudeRemoteControlTitlePrefix` to a name such as
  `games-workspace` to use an explicit Remote Control title like
  `games-workspace: ada-tech` on the next Claude launch. The suffix is the
  existing role window name. When the prefix is omitted, the title is the
  window name. The local session name and tmux grouping have their own settings.
- Set `deliveryStartup` to `coordinator` for an app whose runner this workspace
  owns. Omitted apps and apps marked `external` remain outside startup.
- Delivery startup inherits the caller's SSH agent by default.
  `deliverySshAgent: "checkout"` clears the inherited socket.
- If Delivery Kit uses the packaged workspace adapter, select the path
  `node_modules/@andornaut/workspace-kit/scripts/delivery-adapter.mjs` in
  `delivery-adapter.json`.

The `/sessions` and `/start` package exports support host integration.
Selected admission support has been retired, including the `/owner` and
`/delivery` exports. Use the configured adapter executable for ordinary delivery.

## Upgrade during planned downtime

1. Identify the affected workspace writers and Delivery Kit lanes. Arrange a
   maintenance window and record the package pins, workspace root, current
   bindings, pending decisions, holds, desired delivery state and event cursors.
2. Let affected work reach a safe boundary. Stop its writers and use the
   installed Delivery Kit `runner stop --app ID` from the workspace for each
   affected lane. Verify that the resident exited, both runner locks are free,
   and admitted gates, CI watches and reporting drained. Resolve any remaining
   consumer before changing its installation.
3. If the workspace has selected state, qualify its offline migration with the
   matching reader while affected writers are stopped. Preserve historical
   journal verification and export access. Workspace Kit refuses session,
   startup, and adapter commands while any retired pin exists in
   `.coordination-kit/`.
   This covers `app-coordinator-admission.json`, `workspace-kit-admission.json`,
   and `delivery-kit-admission.json`. Clear them only as part of the qualified
   migration.
4. Install the exact qualified package set. If upgrading from App Coordinator,
   rename `app-coordinator.json` to `workspace-kit.json` and update CLI
   invocations and package imports. Verify the configuration, reported package
   versions and the same work, messages, decisions, holds and delivery cursors
   before restarting.
5. Resume the recorded session bindings. Use `workspace-kit start` for
   workspace-managed lanes and their existing supervisor for externally
   managed lanes. Read back each runner's identity, singleton locks,
   desired control, schedule and cursor. Verify the next scheduled event
   through its recorded receipt.

## Check the package

```sh
make check
npm pack --ignore-scripts
```
