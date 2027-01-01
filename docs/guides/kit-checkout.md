# Use the kit's checkout as the workspace

Use this guide only if the Coordination Kit source checkout will be your workspace root.
For any other destination, see [Move the workspace](operations.md#move-the-workspace-to-another-folder).

## Which copy runs

This workspace has to use the [command that npm installed](getting-started.md#install-on-path), through
[`"kit": "path"`](../reference/configuration.md#the-kit-that-runs). `workspace move` refuses the checkout without that key.

| Copy                           | In this workspace                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| The `coordination-kit` command | Runs. It is a release, so changes in the checkout do not reach the sessions that make them. |
| `node_modules` of the checkout | Not possible: npm would install the package into itself.                                    |
| `dist/cli.js` of the checkout  | Hands each command over to the installed one.                                               |

To try a build, call `dist/cli.js` by its path in a folder that belongs to no workspace, or in a workspace made for the
test. The checks and `make pack` do not use the workspace.

## Move a workspace there

First [add the checkout to the workspace](getting-started.md#add-a-project) if needed.
The move preserves each session's address, conversation and lead.

1. In the old root, add these keys to `coordination-kit.json`, with the ID of the kit's project, and commit. The project
   administers the workspace from then on; without the second key the old root still does.

   ```json
   "kit": "path",
   "coordinator": "coordination-kit",
   ```

2. Run `coordination-kit init` there. `check` warns with `kit-unused` until step 7.
3. Use a shell outside all agent sessions. A new tmux window can inherit
   [session variables](../reference/commands.md#interface) if an agent started the tmux server.

   With sessions still running, try the move. It should make no changes and report `session-running`.
   If it reports `caller-unbound`, switch to a plain shell. Then stop the sessions and repeat the move.

   ```sh
   coordination-kit --workspace OLD workspace move KIT_CHECKOUT   # refused with session-running
   coordination-kit --workspace OLD session stop --all
   coordination-kit --workspace OLD workspace move KIT_CHECKOUT
   ```

4. In the checkout, run `coordination-kit check` and `coordination-kit session start`. It starts the sessions of every
   harness.
5. Commit `coordination-kit.json` in the checkout and its removal in the old root. The checkout is public when its
   repository is, and so are then the names and paths of the projects.
6. The Pi Roam project is named after the kit's project now, and so are the tmux sessions, unless it is the only one.
7. In the old root, run `npm uninstall @andornaut/coordination-kit`. It is a project like the others now. To take it
   out, run `coordination-kit project remove` with its ID.

## Upgrade

Publish the release, then upgrade the command as in [upgrade](operations.md#upgrade), with
`npm install --global --ignore-scripts @andornaut/coordination-kit@latest`. Until then the workspace runs the release before it.
