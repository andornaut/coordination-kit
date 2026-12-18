# Getting started with Workspace Kit

Use Node.js 24.24 or later, Git, tmux, `flock`, and the configured agent
harnesses. Run the setup from the workspace's primary Git checkout.

## Install and register the workspace

1. Choose the workspace root. For one app, use the app's primary checkout and
   register the app at `.`. For a shared workspace, use its coordinator
   checkout and configure each app's path and roles there.
2. Install the exact Coordination Kit, Delivery Kit and Workspace Kit
   releases at the workspace root. Workspace Kit requires Delivery Kit. This
   example uses Coordination Kit 20.3.3, Delivery Kit 18.0.1 and Workspace Kit
   0.19.0. Use the existing pins when joining a configured workspace.

   ```sh
   npm install --save-dev --strict-peer-deps \
     https://github.com/andornaut/coordination-kit/releases/download/v20.3.3/coordination-kit-20.3.3.tgz \
     https://github.com/andornaut/delivery-kit/releases/download/v18.0.1/delivery-kit-18.0.1.tgz \
     https://github.com/andornaut/workspace-kit/releases/download/v0.19.0/workspace-kit-0.19.0.tgz
   ```

3. Follow [Coordination Kit's app workspace setup](https://github.com/andornaut/coordination-kit/blob/v20.3.3/docs/guides/getting-started.md#set-up-an-app-workspace)
   for app configuration and registry bindings. Use its
   [work-file guide](https://github.com/andornaut/coordination-kit/blob/v20.3.3/docs/reference/work-files.md)
   for work records. Give each app whose ID should not name its sessions a
   `short` name in `coordination-kit.json`; see
   [Session names](../reference/workspace-configuration.md#session-names).
   Give each declared role its brief in the brief root that `briefRoot` names;
   see [Startup briefs](../reference/workspace-configuration.md#startup-briefs).
   Create `workspace-kit.json` at the workspace root with `"schema": 3`, and
   optionally the `tmux`, `claude` and `delivery` settings, as described in
   [Workspace Kit settings](../reference/workspace-configuration.md#workspace-kit-settings).
   Ignore the kits' state folders in Git with `/.*-kit/`.
4. For delegated runners, follow
   [Delivery Kit's coordinated setup](https://github.com/andornaut/delivery-kit/blob/v18.0.1/docs/guides/single-app.md#an-existing-coordination-kit-workspace).
   Then
   [configure whether Workspace Kit starts the runner](../reference/workspace-configuration.md#delegated-runner-startup).
   For sessions only, omit `delivery` or leave `delivery.managed` `false`. For independent delivery, use
   [Delivery Kit's standalone setup](https://github.com/andornaut/delivery-kit/blob/v18.0.1/docs/guides/single-app.md#a-lone-repository).

## Check, start, and stop

Check the configuration and kit installs before starting. The read-only check
prints one report and exits 1 if it finds problems.

```sh
npx --no-install workspace-kit check --root .
```

Start the registered sessions and, when delegated, the missing runner. Each
session runs in its app's primary checkout; see
[Working directories](../reference/workspace-configuration.md#working-directories).

```sh
npx --no-install workspace-kit start --root .
```

After starting, `workspace-kit status --root .` reports the sessions, role
checks, the wake pause and the runner.

Use `npx --no-install workspace-kit stop --root .` to pause wakes and stop the
workspace. A verified full start resumes wakes. See
[Stop and restart a workspace](session-operations.md#stop-and-restart-a-workspace)
for prerequisites and blocked exits.

## Change the package set

Install a new Coordination Kit, Delivery Kit or Workspace Kit release, or
change the kit configuration, during planned downtime. Each release's notes
list its required changes.

1. Record pins, bindings, pending decisions, holds, delivery controls,
   schedules and cursors. For an app-only change, drain that app's delivery.
2. Park affected workspace writers. `workspace-kit stop --root .` pauses wakes
   and stops a runner that the workspace manages; stop an external runner with
   the installed Delivery Kit's `stop --root ROOT`. Verify that the resident
   exited, both locks are free, and admitted gates, CI watches and reporting
   have drained. See Delivery Kit's
   [supervision reference](https://github.com/andornaut/delivery-kit/blob/v18.0.1/docs/reference/runner.md#supervision).
3. For selected state, use the matching offline reader and preserve
   verification and export access.
4. Install the exact qualified package set at the workspace root, as in
   [Install and register the workspace](#install-and-register-the-workspace),
   and apply its configuration. Run `workspace-kit check` and verify the
   versions and recorded state before restarting.
5. Resume the recorded bindings. Use `workspace-kit start --root .` for
   managed runners and the existing supervisor for external ones. Verify runner
   identities, singleton locks, controls and cursors, and the next scheduled
   receipt.
6. After a Coordination Kit change, restart each running Claude frontend
   (`workspace-kit stop ADDRESS`, then `workspace-kit start ADDRESS`) or
   reconnect its `coordination-kit` MCP server with `/mcp`, then read its
   inbox. A running frontend keeps its `coordination-kit wake channel` server
   on the code it started with, which can accept wakes that never surface and
   hold later wakes behind them. `workspace-kit status` and `check` report
   each such role as
   `ROLE: wake channel predates the installed Coordination Kit; reconnect /mcp or restart the session`,
   comparing the channel's start time with the change time of the installed
   Coordination Kit CLI. Neither restarts anything.
