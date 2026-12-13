# App Coordinator

App Coordinator starts and inspects registered agent sessions across an
application workspace. It uses Coordination Kit for the registry, work,
messages, decisions, and handoffs. When a workspace delegates runner startup,
App Coordinator reconciles those runners through Delivery Kit.

Each workspace keeps its own configuration, policies, schedules, and state.
Application repositories can use any implementation language. The coordinator
CLI requires Node.js 24.24 or later.

## Install in a workspace

Initialize the workspace and bind its roles with
[Coordination Kit](https://github.com/andornaut/coordination-kit). Install
App Coordinator alongside the workspace's exact Coordination Kit archive.
For coordinated delivery, also install an exact Delivery Kit archive in the
workspace and in each app whose runner startup the workspace manages.

```sh
npm install --save-dev \
  https://github.com/andornaut/coordination-kit/releases/download/v13.2.1/coordination-kit-13.2.1.tgz \
  https://github.com/andornaut/app-coordinator/releases/download/v0.2.0/app-coordinator-0.2.0.tgz
npx --no-install app-coordinator plan --root .
npx --no-install app-coordinator check --root .
```

Use `--role ROLE` to inspect a subset. `brief` and `resume` require explicit
roles. `start` reconciles registered sessions and only the runner lanes
declared in `deliveryStartup`. It preserves existing sessions with matching
identities. Codex launches reuse the configured managed control socket.

## Workspace configuration

Coordination Kit supplies app membership and role bindings. App Coordinator
uses exact role keys, including a single unqualified role assigned to an
app. A role listed under multiple apps needs an unambiguous launch root
before it can run. The optional `roles.json` supplies startup briefs keyed
by exact role ID. Use `roleTypes` to map IDs to shared contract entries.
Coordination Kit 13.3 and later can publish a new public role address. Use that
address for `--role` after publication. Existing pane bindings and checkpoints
continue to use the stored role, and aliases for the renamed role stop applying.

Optional `app-coordinator.json` settings select names and lifecycle ownership.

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
- Set `deliveryStartup` to `coordinator` for an app whose runner this workspace
  owns. Omitted apps and apps marked `external` remain outside startup.
- Delivery startup inherits the caller's SSH agent by default.
  `deliverySshAgent: "checkout"` clears the inherited socket.
- If Delivery Kit uses the packaged workspace adapter, select the path
  `node_modules/@andornaut/app-coordinator/scripts/delivery-adapter.mjs` in
  `delivery-adapter.json`.

The `/sessions` and `/start` package exports support host integration.
The `/owner` and `/delivery` exports require the applicable Coordination Kit
admission and independently qualified owner inputs for selected deployments.
For the App Coordinator admission pin, compute `buildSha256` with
`coordinatorBuildSha256()` and `profileSha256` with
`coordinatorProfileSha256(workspaceRoot)` from `/owner`. Verify both pins
before enrolling a workspace.

## Check the package

```sh
make check
npm pack --ignore-scripts
```
