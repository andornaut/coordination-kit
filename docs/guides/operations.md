# Operations

Run these commands from the workspace root, where `workspace-kit` stands for
`npx --no-install workspace-kit`; see [Usage](../reference/commands.md#usage).
[Commands](../reference/commands.md) defines each command's options, report and
exit status. A report that leaves
something to do names the next command in its `problems`.

| To                                                             | Run                                              |
| -------------------------------------------------------------- | ------------------------------------------------ |
| Check the configuration and kit installs                       | `workspace-kit check`                            |
| See the sessions, crews, wakes and runner                      | `workspace-kit status`                           |
| Resume every session, such as after a reboot or a power loss   | `workspace-kit start`                            |
| Create a session of a harness in each crew without one         | `workspace-kit start --harness H`                |
| Resume the sessions of one crew                                | `workspace-kit start CREW`                       |
| Run at least two sessions of a harness in a crew               | `workspace-kit start CREW --harness H --count 2` |
| Stop one harness, such as one whose quota runs out             | `workspace-kit stop --harness H`                 |
| Stop everything before a reboot                                | `workspace-kit stop --all`                       |
| Put a session under its heading in the Claude or Codex app     | `workspace-kit regroup --session NAME`           |
| Finish the start of a session that did not reach its checkout  | `workspace-kit start CREW`                       |
| Send a session the changes of its startup instructions         | `workspace-kit instruct --session NAME`          |
| Apply a new kit version, launch mode or Remote Control setting | `workspace-kit restart --session NAME`           |

Remove a session from its crew for good with Coordination Kit's
`crew leave NAME` after `stop --session NAME`.

## Steps that need you

Workspace Kit does not answer these, because each is a decision or happens in a
client that has no interface for it:

- **Directory trust.** At a terminal, `start` asks you once for the directories
  of the harness. To an agent it reports `directory-not-trusted` with the command
  to run once you agree, which names them with `--trust`. Claude's dialog stays
  for you when it lists what the directory's settings run: answer it in the pane
  and run `start` again.
- **Sign-in and other first-run prompts.** `start` and `status` name the prompt
  that waits in a pane. Answer it there and run `start` again.
- **A blocked session whose pane or process is not verified.** Inspect the pane.
  Workspace Kit never ends a process that it cannot identify.
- **A session that worked in the workspace root.** It has loaded the root's
  instruction files, which `regroup` cannot remove. Only a new conversation drops
  them.
- **An old title in the Claude app.** A session that was registered under
  another name keeps it. Run `/rename NAME` in the session.
- **A root whose `origin` URL has a path segment named `.git`.** Claude Remote
  Control refuses it, and `check` reports `remote-control-origin-rejected`. Set
  another `origin` URL.
- **Vibe messages.** Vibe has no transport for wakes, so the session collects
  its messages with `coordination-kit msg inbox`.

## Codex conversations

The Codex app groups a conversation by its saved directory: the workspace root
for an app with one crew, and the checkout for an app with several. The frontend
always runs in the checkout.

Codex resumes an archived conversation only after the user unarchives it in the
session's window. `start` names that prompt and leaves it alone.

Codex can refuse to resume a conversation that its server still has loaded, with
`Cannot apply --approve-for-me to a different workspace`. This happens after the
conversation was opened from Codex's task list, or when its session ended soon
after `/new`. Wait 90 seconds, then run `start` once: an earlier try starts the
wait again.

## Configure Vibe's identity hooks

Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/work-with-cli)
(qualified with version 3.2.7) and configure its model in Vibe's own
configuration. Workspace Kit passes `COORDINATION_KIT_ROOT` and
`WORKSPACE_KIT_VIBE_CREW` to the session and leaves the user's model and tool
settings to Vibe.

Add the following entries to Vibe's existing user `hooks.toml` (normally
`~/.vibe/hooks.toml`, or under `VIBE_HOME` if set). Keep existing entries.
A trusted project's hook with the same name takes precedence, so keep
this name unique. See [Vibe hooks](https://docs.mistral.ai/vibe/code/cli/hooks).

```toml
[[hooks]]
name = "coordination-kit-vibe-start"
type = "session_start"
command = '''
if [ -n "${COORDINATION_KIT_ROOT:-}" ] && \
   [ -n "${WORKSPACE_KIT_VIBE_CREW:-}" ] && \
   [ -n "${TMUX_PANE:-}" ]; then
  exec node "$COORDINATION_KIT_ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$COORDINATION_KIT_ROOT" crew join "$WORKSPACE_KIT_VIBE_CREW" --vibe-hook >/dev/null
fi
'''

[[hooks]]
name = "coordination-kit-vibe-end"
type = "session_end"
command = '''
if [ -n "${COORDINATION_KIT_ROOT:-}" ] && \
   [ -n "${WORKSPACE_KIT_VIBE_CREW:-}" ] && \
   [ -n "${TMUX_PANE:-}" ]; then
  exec node "$COORDINATION_KIT_ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$COORDINATION_KIT_ROOT" session end "$WORKSPACE_KIT_VIBE_CREW" >/dev/null
fi
'''
```

The start hook proves the native session, its process and its directory, and the
end hook ends that proof. After Vibe's `/clear` they record the new conversation.
A resumed Vibe conversation can keep its earlier saved directory. Vibe's `/cd`
within the checkout is supported.

## Set up Pi Roam

1. Choose the server. `default` is the one that plain `pi-roam` starts. A server
   that already serves another workspace cannot serve this one: set
   [`harnesses.pi-roam.server`](../reference/configuration.md#pi-roam-server) to
   another name.
2. Start it with `pi-roam start --pi SERVER`, open the page it prints, sign in to a
   model provider there, and choose a model in the server's Session defaults. Pi
   Roam does not use the sign-ins of the `pi` program. Without a default model,
   `start` creates no session.
3. Install Coordination Kit's plugin from the root:

   ```sh
   pi-roam plugin install "$(npx coordination-kit harness extension pi-roam)" --pi SERVER
   ```

4. Run `workspace-kit start --harness pi-roam`.

After an update of Coordination Kit, run `pi-roam restart --pi SERVER`. `pi-roam apply`
keeps the old plugin code.

When a systemd user unit runs the server, use `systemctl --user restart UNIT` instead of
`pi-roam restart`. The second starts a server outside the unit, and the unit then fails in a loop.

Each tool controls its own layer, and a refusal comes from the one that you ran:

| To                                                   | Use                                                |
| ---------------------------------------------------- | -------------------------------------------------- |
| Start, stop or restart the sessions of the workspace | `workspace-kit start`, `stop` or `restart`         |
| See the sessions, their crews and problems           | `workspace-kit status`                             |
| Start, restart or inspect the server and its version | `pi-roam start`, `restart` or `status --pi SERVER` |

`workspace-kit` never stops or restarts the server.

## Rename the workspace root

Run every command from a plain shell outside the workspace's sessions.

1. In the root's own Claude session, while it is idle, run `/cd` with an app's
   checkout. It is the only session whose conversation depends on the root's path.
2. Run `workspace-kit stop --all --root OLD_ROOT`. It reports the root's session as
   blocked and leaves it open. Exit any other session that it reports.
3. Rename the directory.
4. In the root's session, run `/cd NEW_ROOT` and answer the trust prompt. Then
   exit it, because its wake server still names the old path.
5. If the root's remote repository was renamed too, run
   `git -C NEW_ROOT remote set-url origin URL`.
6. Update absolute paths to the old root in configuration, instructions and shell
   files.
7. Run `git worktree repair` in the root, and in each app inside it, with the paths
   of its linked worktrees.
8. Run `workspace-kit start --root NEW_ROOT`, and then
   `workspace-kit status --root NEW_ROOT`. The start registers Claude sessions again
   and moves Codex conversations from the old path.

## Change the package set

Install new kit releases, or change the kit configuration, during planned
downtime. Each release's notes list its required changes.

1. Run `workspace-kit stop --all`. It pauses wakes, ends the sessions and stops a
   runner that the workspace manages. Stop an external runner with
   `delivery-kit runner stop --root ROOT`.
2. Install the exact package set at the workspace root, with the archive URL of
   each kit's release, and apply the configuration changes and migrations of the
   release notes. `workspace-kit init` upgrades no kit: it keeps the versions that `package.json` names.

   ```sh
   npm install --save-dev --strict-peer-deps --ignore-scripts \
     COORDINATION_KIT_URL WORKSPACE_KIT_URL
   ```

   Add the URL of Delivery Kit when the workspace has it.

3. Run `workspace-kit check`.
4. Run `workspace-kit start`, and start an external runner with its supervisor.

When the release notes ask only for a restart, install the packages while the
sessions run, and then run `workspace-kit check` and `workspace-kit restart --all`.
