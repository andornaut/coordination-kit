# Running sessions

`coordination-kit` stands for the command [on `PATH`](getting-started.md#install-on-path).
[Commands](../reference/commands.md#run-sessions) has each command's options and report.

| To                                                                     | Run                                                                                    |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| See questions, messages, sessions, work and what to do next            | `coordination-kit status`, or `status PROJECT` for one project                         |
| Resume every session, such as after a reboot or a power loss           | `coordination-kit session start`                                                       |
| Create a session of a harness at each address without one              | `coordination-kit session start --harness H`                                           |
| Start the sessions of one project or role                              | `coordination-kit session start ADDRESS`                                               |
| Make another harness the lead, and start its session                   | `coordination-kit session start ADDRESS --harness H --lead`                            |
| Run a one-off task in a session of its own                             | `coordination-kit session start ADDRESS --harness H --task TEXT`                       |
| Give a work item to a session of its own                               | `coordination-kit session start ADDRESS --harness H --work WORK`                       |
| Make another harness the lead whose session exists                     | `coordination-kit session lead ADDRESS --harness H`                                    |
| Stop the former lead, which keeps running                              | `coordination-kit session stop ADDRESS --harness OLD`                                  |
| Move the whole workspace to another harness                            | `coordination-kit session start --harness H --lead`, then `session stop --harness OLD` |
| Stop one harness, such as one whose quota runs out                     | `coordination-kit session stop --harness H`                                            |
| Retire a Claude session from the Claude app                            | Archive it there; see [archived sessions](../reference/commands.md#archived-sessions)  |
| Stop everything before a reboot                                        | `coordination-kit session stop --all`                                                  |
| Remove a stopped session for good                                      | `coordination-kit session remove ADDRESS --harness H`                                  |
| Apply a new release, permission mode or Remote Control setting         | `coordination-kit session restart --all`, or `ADDRESS --harness H`                     |
| Send a session the changes of its instructions                         | `coordination-kit session instruct ADDRESS --harness H`                                |
| Put a session under its group in the Claude or Codex app               | `coordination-kit session regroup ADDRESS --harness H`                                 |
| Finish the start of a session that did not reach its working directory | `coordination-kit session start ADDRESS --harness H`                                   |

`session stop`, `restart` and, for Claude and Codex, `regroup` wait up to 10 minutes for each session to be idle, so they
interrupt no turn and lose no question. Answer what a session asks, or add `--now` to `stop` or `restart`.

A [one-off task](../reference/commands.md#one-off-tasks) runs beside the role's own sessions at an address such as
`PROJECT/task-3`. The session sends its result to who started it, closes the task and ends. Its conversation stays in the
harness's app, in Codex and Pi Roam in the archive, also when you end one early: stop it and run `session remove` with its address. With
[`--work`](../reference/commands.md#one-off-sessions-for-work-items) the session works on a work item instead, and ends once
the item is closed, dropped or given to another session.

Each harness except Pi Roam has a tmux session with one window for each of its sessions: `claude` in a workspace of one
project, else `claude-` and [the name of the workspace](../reference/configuration.md#the-name-of-the-workspace). Several workspaces of one
project share it, also with windows of your own, and the kit changes only the windows of its own workspace's sessions.
`session start` prints how to open it. Pi Roam sessions are on the page of its server.

## Steps that need you

The kit does not do these, because each is a decision or happens in a program that has no interface for it:

- **Directory trust.** At a terminal, `session start` asks you once for the directories of the harness. To an agent it
  reports `directory-not-trusted` with the command to run once you agree. To agree in advance to every directory below
  a folder, list it in [`trustedParents`](../reference/configuration.md#user-configuration). Claude's dialog stays for you when it lists
  what the directory's settings run: answer it in the pane and run `session start` again.
- **Sign-in and other first-run prompts.** `session start` and `status` name the prompt that waits in a pane. Answer it
  there and run `session start` again.
- **A blocked session whose pane or process is not verified.** Inspect the pane. The kit never ends a process that it
  cannot identify.
- **A session that worked in the workspace root.** It has loaded the root's instruction files. Only a new
  conversation drops them.
- **An old title in the Claude app.** A session gets its new title when it is launched again. Until then, run
  `/rename NAME` in the session.
- **A root whose `origin` URL has a path segment named `.git`.** Claude Remote Control refuses it. Set another URL.
- **Vibe messages.** Vibe has no transport for wakes, so the session collects its messages with
  `coordination-kit msg list`.

## Codex conversations

Codex resumes an archived conversation only after you unarchive it in the session's window.

Codex can refuse to resume a conversation that its server still has loaded, with
`Cannot apply --approve-for-me to a different workspace`. This happens after the conversation was opened from Codex's
task list, or when its session ended soon after `/new`. Wait 90 seconds, then run `session start` once: an earlier try
starts the wait again.

In Codex, `/new` can ask where to run and start the conversation in a new worktree, and `/resume` can open an earlier
conversation. Such a one is not the session's:
`status` says that the pane shows another conversation. `coordination-kit session restart ADDRESS --harness codex`
returns the pane to the session's own. The other conversation stays in Codex.

## Vibe

Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/work-with-cli)
(qualified with version 3.2.7) and configure its models in Vibe's own
configuration. [`harnesses.vibe.model`](../reference/configuration.md#model-and-effort) can choose
one of them for new sessions. Leave `session_logging.save_dir` at its default, where the kit looks for saved
conversations.

Open Vibe with `session start ADDRESS --harness vibe`. Vibe does not tell its shell which session it is, so the kit
chooses the ID and passes it on. In a Vibe that you opened yourself, a command that needs a session is refused
(`caller-unbound`).

After `/clear` in Vibe the session keeps its address, messages and work items, but the new conversation has not
read the kit's rules: tell it to run `coordination-kit session join`. `session list` shows the earlier conversation until the
next `session restart` or stop and start, which resumes the new one. After two `/clear` in a row without a turn between
them it opens an empty conversation. After `/resume` in Vibe it returns to the session's own.

## Pi

`session start --harness pi` opens Pi with the kit's [extension](../../extensions/pi.ts), so there is nothing to install. The
extension:

- puts the notice of a new message in front of the session, also during a turn
- gives the commands that the session and its subagents run the session's ID, so that they act for its role
- keeps the role, the name and the configured model and effort after `/new`, and moves the role back when you `/resume` the
  conversation before it

To let a Pi that you open yourself take part, load the extension and then tell the session to
[join](getting-started.md#join-a-session-that-you-started):

```sh
pi --extension "$(coordination-kit harness extension pi)"
```

Do not add it with `pi install`: subagents would load it too, and the kit would take one of them for the session.

Without the extension such a session can still run the kit's commands, but hears of no new messages. The extension belongs
to the kit that prints its path, so an upgrade of the kit brings the new one: restart the session to load it.

## Set up Pi Roam

One server serves all workspaces, with one page and one sign-in. When it already serves another
workspace, only step 4 is left.

1. Choose the server. `default` is the one that plain `pi-roam` starts. For a separate server, set
   [`harnesses.pi-roam.server`](../reference/configuration.md#launch) to another name.
2. Start it with `pi-roam start --pi SERVER`, open the page it prints, sign in to a
   model provider there or install the plugin of a local one, and choose a model in the server's Session defaults or in
   [`harnesses.pi-roam.model`](../reference/configuration.md#model-and-effort). Without either,
   `start` creates no session. Pi Roam does not use the sign-ins of the `pi` program.
3. Install the [plugin](../../extensions/pi-roam/README.md) once for all workspaces. It delivers the kit's notices to the
   sessions of the server, lets them act for their roles and lets the kit create, name, move and archive sessions. Install it
   from the latest release tag. Find the tag with
   `gh release view -R andornaut/coordination-kit --json tagName`, or on the
   [releases page](https://github.com/andornaut/coordination-kit/releases). Replace `vX.Y.Z` in this
   source with that tag:

   ```sh
   pi-roam plugin install git:github.com/andornaut/coordination-kit@vX.Y.Z --yes --pi SERVER
   ```

   Each workspace must have its pinned kit installed in its own `node_modules`, which the plugin runs for that
   workspace, or use [the user's command](../reference/configuration.md#the-kit-that-runs). The plugin looks for that
   one where the kit does: in [`searchPath`](../reference/configuration.md#user-configuration), on the server's `PATH` and in the usual
   folders, and names it to agents by its path. Pi Roam loads only one copy: if an earlier folder installation
   exists, remove it with `pi-roam plugin remove FOLDER` before installing the tagged source.

   To move to a new tag, remove the old source and install the new one. Pi Roam keys a source without its ref,
   so `plugin update` does not move a pinned tag:

   ```sh
   pi-roam plugin sources --pi SERVER
   pi-roam plugin remove OLD_SOURCE --pi SERVER
   pi-roam plugin install NEW_SOURCE --yes --pi SERVER
   ```

   `OLD_SOURCE` and `NEW_SOURCE` are the full old and new
   `git:github.com/andornaut/coordination-kit@vX.Y.Z` sources. Update each workspace's pinned kit separately;
   the plugin runs that copy for the workspace.

4. Run `coordination-kit session start --harness pi-roam`.

A session that you create on the page joins with [`session join`](getting-started.md#join-a-session-that-you-started),
which also sets its location to the project's folder. Without that location it gets no wakes: when it was changed
since, set it on the page or join again.

The page shows the sessions of each workspace in one Pi Roam project, with
[the name of the workspace](../reference/configuration.md#the-name-of-the-workspace). Two workspaces with
an equal name get two Pi Roam projects with that name, each in its own folder. A session stays in the Pi Roam project
that has it, so move one that is elsewhere on the page.

When a systemd user unit runs the server and you need to restart it, use `systemctl --user restart UNIT` instead of
`pi-roam restart`. The second starts a server outside the unit, and the unit then fails in a loop.

The kit starts the server when it does not run, and never stops or restarts it. Use `pi-roam status --pi SERVER` for
the server and its version, and `coordination-kit status` for the sessions.
