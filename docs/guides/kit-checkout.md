# Use the kit's checkout as the workspace

How to run a workspace from the checkout of Coordination Kit itself, and how to move one there. Any other folder needs
only [move the workspace](operations.md#move-the-workspace-to-another-folder).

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

The checkout has to be a project of the workspace. One move takes the sessions of all harnesses along: each keeps its
address, conversation and lead.

1. In the old root, add these keys to `coordination-kit.json`, with the ID of the kit's project, and commit. The project
   administers the workspace from then on; without the second key the old root still does.

   ```json
   "kit": "path",
   "coordinator": "coordination-kit",
   ```

2. Run `coordination-kit init` there. `check` warns with `kit-unused` until step 7.
3. Open a plain shell: one outside the sessions of the workspace, without the
   [variables that identify a session](../reference/commands.md#interface). A new tmux window can inherit them, when an agent's shell started the
   tmux server. `workspace move` refuses such a shell, also that of an agent of another workspace. An agent of another
   workspace can open a plain shell in tmux when the user asks it to.

   Run the move once while the sessions still run. It changes nothing then. `session-running` means that the shell is
   right, and `caller-unbound` that it is not. Then stop the sessions and run it again:

   ```sh
   coordination-kit --workspace OLD workspace move KIT_CHECKOUT   # refused with session-running
   coordination-kit --workspace OLD session stop --all
   coordination-kit --workspace OLD workspace move KIT_CHECKOUT
   ```

4. In the checkout, run `coordination-kit check` and `coordination-kit session start`. It starts the sessions of every
   harness.
5. Commit `coordination-kit.json` in the checkout and its removal in the old root. The checkout is public when its
   repository is, and so are then the names and paths of the projects.
6. The tmux sessions are named after the new folder unless
   [`tmuxSessionSuffix`](../reference/configuration.md#launch) is set. Pi Roam leaves its sessions in the project of its page
   that is named after the old root. On the page, give that project the name of the kit's project and the checkout as
   its folder. Otherwise `session start` can warn with `pi-roam-defaults-not-set`, and new sessions get a project of their own.
7. In the old root, run `npm uninstall @andornaut/coordination-kit`. It is a project like the others now. To take it
   out, run `coordination-kit project remove` with its ID.

## Upgrade

Publish the release, then upgrade the command as in [upgrade](operations.md#upgrade), with
`npm install --global --ignore-scripts NEW_RELEASE_URL`. Until then the workspace runs the release before it.
