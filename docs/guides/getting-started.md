# Getting started with Workspace Kit

## Prerequisites

- Node.js 24.24 or later, Git, tmux, `flock` and the agent harnesses the roles use.
- A Coordination Kit workspace: apps, roles and registry bindings. See
  [Coordination Kit's getting started](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md).
- Delivery Kit, which Workspace Kit requires. See
  [Delivery Kit's getting started](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md).

Run the setup from the workspace's primary Git checkout.

## Install and register the workspace

1. Choose the workspace root. For one app, use the app's primary checkout and
   register the app at `.`. For a shared workspace, use its coordinator
   checkout and configure each app's path and roles there.
2. Install the exact Coordination Kit, Delivery Kit and Workspace Kit
   releases at the workspace root. This example uses Coordination Kit 22.0.0,
   Delivery Kit 20.0.0 and Workspace Kit 0.25.0. Use the existing pins when
   joining a configured workspace.

   ```sh
   npm install --save-dev --strict-peer-deps \
     https://github.com/andornaut/coordination-kit/releases/download/v22.0.0/coordination-kit-22.0.0.tgz \
     https://github.com/andornaut/delivery-kit/releases/download/v20.0.0/delivery-kit-20.0.0.tgz \
     https://github.com/andornaut/workspace-kit/releases/download/v0.25.0/workspace-kit-0.25.0.tgz
   ```

3. Follow [Coordination Kit's app workspace setup](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md#set-up-an-app-workspace)
   for app configuration and registry bindings, and its
   [work-file guide](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/work-files.md)
   for work records. In `coordination-kit.json`:
   - give each app whose ID should not name its sessions a `short` name; see
     [Session names](../design/architecture.md#session-names);
   - give each declared role its role instructions in the directory that
     `instructionsRoot` names, by default `docs/roles`; see
     [Startup instructions](../design/architecture.md#startup-instructions).
4. Create `workspace-kit.json` at the workspace root with `"schema": 5` and any
   [settings](../reference/configuration.md) the workspace needs. Ignore the
   kits' state folders in Git with `/.*-kit/`.
5. Choose who runs delivery:

   | Delivery                        | Setup                                                                                                                                                                                                                                                |
   | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Runner started by Workspace Kit | Follow [Delivery Kit's coordinated setup](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md#an-existing-coordination-kit-workspace) and set [`delivery.managed`](../reference/configuration.md#delivery) to `true`. |
   | Runner managed elsewhere        | Follow the same coordinated setup and omit `delivery` or leave `delivery.managed` `false`.                                                                                                                                                           |
   | Sessions only                   | Omit `delivery` or leave `delivery.managed` `false`.                                                                                                                                                                                                 |
   | Independent delivery            | Use [Delivery Kit's standalone setup](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md#a-lone-repository).                                                                                                         |

## Check, start and stop

Check the configuration and kit installs before starting. The read-only check
prints one report and exits 1 if it finds problems.

```sh
npx --no-install workspace-kit check --root .
```

Start the registered sessions and, when the workspace manages it, the missing
runner. Each session runs in its app's
[working directory](../design/architecture.md#working-directories).

```sh
npx --no-install workspace-kit start --all --root .
```

`workspace-kit status --root .` then reports the sessions, role checks, the
wake pause and the runner. `workspace-kit stop --all --root .` pauses wakes
and stops the workspace, and a verified `start --all` resumes wakes. See
[Operations](operations.md) for recovery, handoffs and stopping, and
[Commands](../reference/commands.md) for every command and report.

## Next step

Set up a workspace on top of Workspace Kit:
[Games Workspace getting started](https://github.com/andornaut/games-workspace/blob/main/docs/guides/getting-started.md).
