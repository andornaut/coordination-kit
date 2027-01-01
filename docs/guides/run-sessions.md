# Running sessions

Run these commands [from your workspace](getting-started.md#install-on-path). Replace `ADDRESS` with a
project or role such as `shop/review`, and `H` with a harness such as `codex`. The first session to join
a role becomes its **lead** and receives messages sent to the role. [Commands](../reference/commands.md#run-sessions)
lists all options and results.

| To                                                               | Run                                                                                    |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| See questions, messages, sessions, work and what to do next      | `coordination-kit status`, or `status PROJECT` for one project                         |
| Resume every session, such as after a reboot or a power loss     | `coordination-kit session start`                                                       |
| Create a session of a harness at each address without one        | `coordination-kit session start --harness H`                                           |
| Start the sessions of one project or role                        | `coordination-kit session start ADDRESS`                                               |
| Make another harness the lead, and start its session             | `coordination-kit session start ADDRESS --harness H --lead`                            |
| Run a one-off task in a session of its own                       | `coordination-kit session start ADDRESS --harness H --task TEXT`                       |
| Give a work item to a session of its own                         | `coordination-kit session start ADDRESS --harness H --work WORK`                       |
| Make an existing session the lead without starting it            | `coordination-kit session lead ADDRESS --harness H`                                    |
| Stop the former lead after switching                             | `coordination-kit session stop ADDRESS --harness OLD`                                  |
| Move the whole workspace to another harness                      | `coordination-kit session start --harness H --lead`, then `session stop --harness OLD` |
| Stop one harness, such as one whose quota runs out               | `coordination-kit session stop --harness H`                                            |
| Retire a session from its app or page                            | Archive it there; see [archived sessions](../reference/commands.md#archived-sessions)  |
| Stop everything before a reboot                                  | `coordination-kit session stop --all`                                                  |
| Remove a stopped session for good                                | `coordination-kit session remove ADDRESS --harness H`                                  |
| Apply a new release, permission mode or Remote Control setting   | `coordination-kit session restart --all`, or `ADDRESS --harness H`                     |
| Send updated instructions to a session                           | `coordination-kit session instruct ADDRESS --harness H`                                |
| Put a session under its group in the Claude or Codex app         | `coordination-kit session regroup ADDRESS --harness H`                                 |
| Retry a start that stopped before reaching the working directory | `coordination-kit session start ADDRESS --harness H`                                   |

`session stop`, `restart` and, for Claude and Codex, `regroup` wait up to 10 minutes for sessions to become
idle. Answer any pending questions first. Adding `--now` to `stop` or `restart` can interrupt a turn.

A [one-off task](../reference/commands.md#one-off-tasks) gets a separate session at an address like
`PROJECT/task-3`. It replies to the requesting agent, or to the role if you started it from a shell.
When the agent closes the task, the session ends once idle. To end it early, stop it and run `session remove`
with the task's address. Either way, the conversation stays in the harness. Codex, Pi Roam and Vibe archive it.

[Differences between the harnesses](../reference/commands.md#differences-between-the-harnesses) lists what Claude, Codex,
Pi Roam and Grok Build do differently.

Use [`--work`](../reference/commands.md#one-off-sessions-for-work-items) for an existing work item.
The session ends when the item closes, the agent drops it or another session takes it.

`session start` prints how to open the sessions. Pi Roam sessions appear on the page of the server
that it names.
Other harnesses use one tmux window per agent. For example, Claude windows share the `claude` tmux session
across single-project workspaces. A multi-project workspace uses `claude-` followed by
[the workspace name](../reference/configuration.md#the-name-of-the-workspace).
The kit changes only its own workspace's windows. With tmux's default keys, `Ctrl-b n` goes to the next window
and `Ctrl-b d` leaves tmux while the agents keep running.

## Steps that need you

- **Directory trust.** In a terminal, `session start` asks you to approve directories the harness
  needs to trust. Without a terminal, `directory-not-trusted` includes the command to run after approval.
  To trust all directories below a folder, add it to [`trustedParents`](../reference/configuration.md#user-configuration).
  If Claude shows what the directory's settings will run, answer in the pane and retry `session start`.
- **Sign-in and other first-run prompts.** `session start` and `status` identify the prompt.
  Answer in the pane and retry `session start`.
- **A blocked session whose pane or process is not verified.** Inspect the pane. The kit never ends a process that it
  cannot identify.
- **A session that worked in the workspace root.** It has loaded the root's instruction files. Only a new
  conversation drops them.
- **An old title in the Claude app.** A session gets its new title when it is launched again. Until then, run
  `/rename NAME` in the session.
- **A root whose `origin` URL has a path segment named `.git`.** Claude Remote Control refuses it. Set another URL.
- **A Vibe session without wakes.** `status` reports `session-not-connected`. If the window shows another conversation,
  go back to the session's own. Otherwise run the restart that it names.
- **A Grok session without wakes.** `status` reports `session-not-connected`, as after `/new`. Run the restart that it
  names. Going back to the earlier conversation in the window does not help.

## Codex conversations

Codex resumes an archived conversation only after you unarchive it in the session's window.

Codex can refuse to resume a conversation that its server still has loaded, with
`Cannot apply --approve-for-me to a different workspace`. This happens after the conversation was opened from Codex's
task list, or when its session ended soon after `/new`. Wait 90 seconds, then run `session start` once: an earlier try
starts the wait again.

If you use `/new` to start in a new worktree or `/resume` to open another conversation, `status` may
report that the pane shows a different conversation. Run `coordination-kit session restart ADDRESS --harness codex`
to return to the registered conversation. Codex keeps the other one.

## Vibe

Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/work-with-cli)
(tested with versions 3.2.9 and 3.2.10) and configure its models in Vibe's own
configuration. [`harnesses.vibe.model`](../reference/configuration.md#model-and-effort) can choose
one of them for new sessions. Leave `session_logging.save_dir` at its default, where the kit looks for saved
conversations.

Open Vibe with `session start ADDRESS --harness vibe`. Vibe does not tell its shell which session it is, so the kit
chooses the ID and passes it on. In a Vibe that you opened yourself, a command that needs a session is refused
(`caller-unbound`), and no message wakes it.

The kit wakes the session through a [relay](../reference/messages.md#vibe-relay) in front of Vibe's app server. Install Vibe with
`uv tool install mistral-vibe`, which puts the files that it needs beside `vibe`. While you have another conversation open
in the window, messages wait until you return. In the mode `auto`, Vibe can ask you about a risky command that follows from a message.

After `/clear`, Vibe keeps the session's address, messages and work items. Tell the new conversation to run
`coordination-kit session join` to read the rules. Until the next restart, `session list` shows the previous
conversation.

A restart or a stop followed by a start normally resumes the new conversation. Two consecutive `/clear`
commands without a turn between them leave an empty conversation. If you used `/resume` to switch
conversations, restarting returns you to the registered one.

## Grok Build

Install [Grok Build](https://docs.x.ai/build/overview), until November 2026 the Cursor CLI (tested with version 2.0.31 on
Linux), and sign in with `grok login`. The old `cursor-agent` command is not supported.

Open Grok with `session start ADDRESS --harness grok`. The kit then wakes it for new messages through a
[companion](../reference/messages.md#grok-companion). A Grok that you opened yourself can run
`coordination-kit session join ADDRESS`, but no message wakes it until you exit it and run `session start`. The wakes
are tested with a stand-in for the model, and not yet with a real one. macOS is untested.

- **After `/new`** the first kit command of the new conversation moves the session to it. Grok keeps the earlier conversation open in
  the window, so wakes end until `coordination-kit session restart ADDRESS --harness grok`. After `/fork` they go on.
- **Model and effort.** A choice in the window that Grok saves for all sessions can end the wakes until a restart. Set
  [`harnesses.grok`](../reference/configuration.md#model-and-effort) instead.
- **Approvals.** In the mode `auto`, Grok can ask you about the command of a notice. `status` then says that the session
  waits for an answer.
- **Title.** Grok takes no title at launch. Use `/rename NAME` in the window.
- **Reviews.** `work review` cannot run on Grok. Choose [another harness](../reference/configuration.md#review).
- **Stopping.** `session stop` waits while the window shows a question or a draft. Each session takes a background process
  of Grok that ends about 11 seconds after the window.

## Pi

`session start --harness pi` loads the [Pi extension](../../extensions/pi.ts) automatically. The extension

- delivers new message notices even during a turn
- passes the session ID to commands the agent and its subagents run so they act for the same role
- keeps the role, name, configured model and effort after `/new` and restores the role to the previous
  conversation if you resume it with `/resume`

If you start Pi yourself, load the extension and tell the session to
[join](getting-started.md#join-a-session-that-you-started):

```sh
pi --extension "$(coordination-kit harness extension pi)"
```

Do not add it with `pi install`: subagents would load it too, and the kit would take one of them for the session.

Without the extension you can still run kit commands, but you won't get message notices.
After upgrading the kit, restart the session to load the updated extension.

## Set up Pi Roam

You can use one server and sign-in for all your workspaces. If the server already has the plugin and a
default model, skip to step 4. Replace `SERVER` with the server name in each command.

1. Choose the server. `default` is the one that plain `pi-roam` starts. For a separate server, set
   [`harnesses.pi-roam.server`](../reference/configuration.md#launch) to another name.
2. Start it with `pi-roam start --pi SERVER`, open the page it prints, sign in to a
   model provider there or install the plugin of a local one, and choose a model in the server's Session defaults or in
   [`harnesses.pi-roam.model`](../reference/configuration.md#model-and-effort). Without either,
   `start` creates no session. Pi Roam does not use the sign-ins of the `pi` program.
3. Install the [plugin](../../extensions/pi-roam/README.md) once for all workspaces. It delivers the kit's notices to the
   sessions of the server, lets them act for their roles and lets the kit create, name, move and archive sessions.
   Through it, a model of the server can also [review work](getting-started.md#require-a-review). Install it
   from the latest release tag. Find the tag with
   `gh release view -R andornaut/coordination-kit --json tagName`, or on the
   [releases page](https://github.com/andornaut/coordination-kit/releases). Replace `vX.Y.Z` in this
   source with that tag:

   ```sh
   pi-roam plugin install git:github.com/andornaut/coordination-kit@vX.Y.Z --yes --pi SERVER
   ```

   The plugin runs [each workspace's copy of the kit](../reference/configuration.md#the-kit-that-runs).
   For `"kit": "path"`, it looks in [`searchPath`](../reference/configuration.md#user-configuration),
   the server's `PATH` and the usual folders, then gives agents the full path.
   Pi Roam loads only one copy of the plugin. Remove any previous folder installation with
   `pi-roam plugin remove FOLDER --pi SERVER` before installing the tagged source.

   To move to a new tag, remove the old source and install the new one. Pi Roam keys a source without its ref,
   so `plugin update` does not move a pinned tag:

   ```sh
   pi-roam plugin sources --pi SERVER
   pi-roam plugin remove OLD_SOURCE --pi SERVER
   pi-roam plugin install NEW_SOURCE --yes --pi SERVER
   ```

   `OLD_SOURCE` and `NEW_SOURCE` are the full old and new
   `git:github.com/andornaut/coordination-kit@vX.Y.Z` sources. Update each workspace's pinned kit separately;
   the plugin runs that copy for the workspace. One plugin serves workspaces of several releases: use the newest release
   among them. `check` and `status` warn when the plugin is of another release than the kit, and report one that does not fit it, with the
   commands that replace the plugin or upgrade the kit.

4. Run `coordination-kit session start --harness pi-roam`.

If you create a session on the server's page, use [`session join`](getting-started.md#join-a-session-that-you-started).
It sets the session's location to the project folder. If you change that location, notices stop until you
restore it on the page or join again.

New sessions share a Pi Roam project named after [the workspace](../reference/configuration.md#the-name-of-the-workspace).
Workspaces with the same name get separate Pi Roam projects in different folders. To move an existing
session to another project, use the server's page.

When a systemd user unit runs the server and you need to restart it, use `systemctl --user restart UNIT` instead of
`pi-roam restart`. The second starts a server outside the unit, and the unit then fails in a loop.

The kit starts the server when it does not run, and never stops or restarts it. Use `pi-roam status --pi SERVER` for
the server and its version, and `coordination-kit status` for the sessions.
