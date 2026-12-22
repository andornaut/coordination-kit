# Getting started with Workspace Kit

## Prerequisites

- Node.js 24.24 or later, Git, tmux, `flock` and the agent harnesses that you use.
- A Coordination Kit workspace with its apps and crews. See
  [Coordination Kit's getting started](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md).
- Delivery Kit, which Workspace Kit requires. See
  [Delivery Kit's getting started](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md).

Run the setup from the workspace's primary Git checkout.

## Install and register the workspace

1. Choose the workspace root. For one app, use the app's primary checkout and
   register the app at `.`. For a shared workspace, use its coordinator
   checkout and configure each app's path and crews there.
2. Install the exact Coordination Kit, Delivery Kit and Workspace Kit
   releases at the workspace root. This example uses Coordination Kit 25.0.0,
   Delivery Kit 24.1.0 and Workspace Kit 3.0.0. Use the existing pins when
   joining a configured workspace.

   ```sh
   npm install --save-dev --strict-peer-deps \
     https://github.com/andornaut/coordination-kit/releases/download/v25.0.0/coordination-kit-25.0.0.tgz \
     https://github.com/andornaut/delivery-kit/releases/download/v24.1.0/delivery-kit-24.1.0.tgz \
     https://github.com/andornaut/workspace-kit/releases/download/v3.0.0/workspace-kit-3.0.0.tgz
   ```

3. Follow [Coordination Kit's app workspace setup](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md#set-up-an-app-workspace)
   for the app configuration, and its
   [work-file guide](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/work-files.md)
   for work records. In `coordination-kit.json`:
   - set `short` and `name` as required by Coordination Kit; see
     [Session names](../design/architecture.md#session-names);
   - give each declared crew its instructions in the directory that
     `instructionsRoot` names; see
     [Startup instructions](../design/architecture.md#startup-instructions).
4. Create `workspace-kit.json` at the workspace root with `"schema": 6` and any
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

Start a session of the harness in each crew and, when the workspace manages it,
the missing runner. Each session runs in its app's
[working directory](../design/architecture.md#working-directories).

```sh
npx --no-install workspace-kit start --harness claude --root .
```

`workspace-kit status --root .` then reports the sessions, their crews, the
wake pause and the runner. `workspace-kit stop --all --root .` pauses wakes
and stops the workspace, and the next verified `start` resumes both. See
[Operations](operations.md) for daily use, and
[Commands](../reference/commands.md) for every command and report.

## Next step

Set up a workspace on top of Workspace Kit:
[Games Workspace getting started](https://github.com/andornaut/games-workspace/blob/main/docs/guides/getting-started.md).
