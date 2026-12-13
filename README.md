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
For coordinated delivery, install an exact Delivery Kit archive at version
11.7.0 or later in the 11.x series in the workspace and in each app whose
runner startup the workspace manages.

```sh
npm install --save-dev \
  https://github.com/andornaut/coordination-kit/releases/download/v13.6.1/coordination-kit-13.6.1.tgz \
  https://github.com/andornaut/workspace-kit/releases/download/v0.4.0/workspace-kit-0.4.0.tgz
npx --no-install workspace-kit plan --root .
npx --no-install workspace-kit check --root .
```

Use `--role ROLE` to inspect a subset. `brief` and `resume` require explicit
roles. `start` resumes registered sessions and starts missing runners for the lanes
declared in `deliveryStartup`. Existing runners stay in place. Startup
authority comes from the workspace adapter and app configuration. Codex
launches reuse the configured managed control socket.

Orientation results report `senderVerification` from the store alongside the
message state and wake outcome. In the admitted launcher, the recipient slot
routes the orientation. The native provider must attest the invoking Claude or
Codex conversation when its native session ID is present. Standalone launches
without that context queue orientation with unverified sender attribution.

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
The `/owner` and `/delivery` exports require the applicable Coordination Kit
admission and independently qualified owner inputs for selected deployments.
For the Workspace Kit admission pin, compute `buildSha256` with
`coordinatorBuildSha256()` and `profileSha256` with
`coordinatorProfileSha256(workspaceRoot)` from `/owner`. Verify both pins
before enrolling a workspace.

## Upgrade during planned downtime

1. Identify the affected workspace writers and Delivery Kit lanes. Arrange a
   maintenance window and record the package pins, workspace root, current
   bindings, pending decisions, holds, desired delivery state and event cursors.
2. Let affected work reach a safe boundary. Stop its writers and use the
   installed Delivery Kit `runner stop --app ID` from the workspace for each
   affected lane. Verify that the resident exited, both runner locks are free,
   and admitted gates, CI watches and reporting drained. Resolve any remaining
   consumer before changing its installation.
3. Install the exact qualified package set. For the 0.3.0 upgrade, rename
   `app-coordinator.json` to `workspace-kit.json`, update package imports and
   CLI invocations, and requalify any existing admission pin as
   `workspace-kit-admission.json` for the new build and profile. Run any
   supported state migration while the affected writers are stopped. Verify the configuration,
   reported package versions and the same work, messages, decisions, holds
   and delivery cursors before restarting.
4. Resume the recorded session bindings. Use `workspace-kit start` for
   workspace-managed lanes and their existing supervisor for externally
   managed lanes. Read back each runner's identity, singleton locks,
   desired control, schedule and cursor. Verify the next scheduled event
   through its recorded receipt.

## Check the package

```sh
make check
npm pack --ignore-scripts
```
