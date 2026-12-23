# Getting started with Workspace Kit

## Prerequisites

- Node.js 24.24 or later, Git, tmux, `flock` and the agent harnesses that you use.
- A Git repository for the workspace root and a primary Git checkout of each app.
  Each app needs at least one commit and one Git remote, or `check` reports a problem.

## Install and register the workspace

1. Choose the workspace root. For one app, use the app's primary checkout. For
   a shared workspace, use a repository of its own beside the apps.
2. In the root, run `init` with the primary checkout of each app, or with
   `--app .` for the root itself:

   ```sh
   npx --yes --legacy-peer-deps \
     https://github.com/andornaut/workspace-kit/releases/download/v10.1.0/workspace-kit-10.1.0.tgz \
     init --app ../ada --app ../archie
   ```

   It installs Coordination Kit, Delivery Kit and Workspace Kit, writes the
   configuration and runs `check`. `--legacy-peer-deps` keeps `npx` from looking
   for the other two kits in the npm registry. See [`init`](../reference/commands.md#init).

3. Commit the files that the report lists under "Changed files", each in its own
   repository, and run one of the commands under "Next", for the harness you want.

Run `init` again with another `--app` to add an app later. To give an app
several crews, another name or instructions, edit `coordination-kit.json`. See
[Coordination Kit's configuration](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/configuration.md),
[Session names](../design/architecture.md#session-names) and
[Startup instructions](../design/architecture.md#startup-instructions).
[Configuration](../reference/configuration.md) lists the settings of
`workspace-kit.json`.

In a clone of a configured workspace, run `npm ci` instead.

## Choose who runs delivery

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

`npx --no-install workspace-kit status --root .` then reports the sessions, their
crews, the wake pause and the runner. `npx --no-install workspace-kit stop --all --root .`
pauses wakes and stops the workspace, and the next verified `start` resumes both. See
[Operations](operations.md) for daily use, and
[Commands](../reference/commands.md) for every command and report.

## Next step

Set up a workspace on top of Workspace Kit:
[Games Workspace getting started](https://github.com/andornaut/games-workspace/blob/main/docs/guides/getting-started.md).
