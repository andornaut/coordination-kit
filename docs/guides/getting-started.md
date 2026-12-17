# Getting started with Workspace Kit

Use Node.js 24.24 or later, Git, tmux, `flock`, and the configured agent
harnesses. Run the setup from the workspace's primary Git checkout.

## Install and register the workspace

1. Choose the workspace root. For one app, use the app's primary checkout and
   register the app at `.`. For a shared workspace, use its coordinator
   checkout and configure each app's path and roles there.
2. Install the exact Coordination Kit and Workspace Kit releases. This example
   uses Coordination Kit 18.0.0 and Workspace Kit 0.9.0. Use the existing pins
   when joining a configured workspace.

   ```sh
   npm install --save-dev --strict-peer-deps \
     https://github.com/andornaut/coordination-kit/releases/download/v18.0.0/coordination-kit-18.0.0.tgz \
     https://github.com/andornaut/workspace-kit/releases/download/v0.9.0/workspace-kit-0.9.0.tgz
   ```

3. Follow [Coordination Kit's app workspace setup](https://github.com/andornaut/coordination-kit/blob/v18.0.0/docs/guides/getting-started.md#set-up-an-app-workspace)
   for app configuration and registry bindings. Use its
   [work-file guide](https://github.com/andornaut/coordination-kit/blob/v18.0.0/docs/reference/work-files.md)
   for work records. Set optional window names and the session namespace in
   [Workspace Kit settings](../reference/workspace-configuration.md#workspace-kit-settings).
4. For delegated runners, follow
   [Delivery Kit's coordinated setup](https://github.com/andornaut/delivery-kit/blob/v13.0.0/docs/guides/single-app.md#one-app-with-coordination-kit).
   The pair above was tested with Delivery Kit 13.0.0. Install the same
   Delivery Kit pin in the workspace and each managed app checkout, then
   [configure which runners Workspace Kit starts](../reference/workspace-configuration.md#delegated-runner-startup).
   For sessions only, omit delivery settings. For independent delivery, use
   [Delivery Kit's standalone setup](https://github.com/andornaut/delivery-kit/blob/v13.0.0/docs/guides/single-app.md#delivery-kit-alone).

## Check, start, and stop

Review the app roots, registered roles, effective harnesses, and any reported
blockers with the read-only commands.

```sh
npx --no-install workspace-kit plan --root .
npx --no-install workspace-kit check --root .
```

Start the registered sessions and any missing delegated runners.

```sh
npx --no-install workspace-kit start --root .
```

Use `npx --no-install workspace-kit stop --root .` to pause wakes and stop the
workspace. A verified full start resumes wakes. See
[Stop and restart a workspace](session-operations.md#stop-and-restart-a-workspace)
for prerequisites and blocked exits.
