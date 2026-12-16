# Workspace Kit

Workspace Kit plans, starts, stops, and recovers registered agent sessions for
one or more apps. It can also start Delivery Kit runners delegated to the
workspace. [Games Workspace](https://github.com/andornaut/games-workspace) is one instance.

## Install in a workspace

Use Node.js 24.24 or later, tmux, and the configured agent harnesses. Run
these commands from the workspace root. For one app, register the app at `.`.

1. Install the Coordination Kit and Workspace Kit archives.

   ```sh
   npm install --save-dev \
     https://github.com/andornaut/coordination-kit/releases/download/v17.0.0/coordination-kit-17.0.0.tgz \
     https://github.com/andornaut/workspace-kit/releases/download/v0.8.0/workspace-kit-0.8.0.tgz
   ```

2. Create the workspace and bind its roles using the
   [Coordination Kit setup guide](https://github.com/andornaut/coordination-kit/blob/v17.0.0/docs/guides/getting-started.md#set-up-an-app-workspace).
3. Check the registered sessions before starting them.

   ```sh
   npx --no-install workspace-kit check --root .
   npx --no-install workspace-kit start --root .
   ```

## Documentation

See the [documentation index](https://github.com/andornaut/workspace-kit/blob/main/docs/README.md)
for session operations, delegated runner startup, compatibility, and work tracking.

### Workspace configuration

[Settings, supported versions, and delegated runners](https://github.com/andornaut/workspace-kit/blob/main/docs/reference/workspace-configuration.md).

### Stop and restart a workspace

[Session operations and recovery](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/session-operations.md#stop-and-restart-a-workspace).

### Upgrade during planned downtime

[Downtime and upgrade procedure](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/upgrading.md#upgrade-during-planned-downtime).

### Check the package

[Source and archive checks](https://github.com/andornaut/workspace-kit/blob/main/docs/README.md#check-the-package).
