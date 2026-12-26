# Architecture

Workspace Kit runs the sessions of a Coordination Kit workspace's crews in tmux,
sends each its startup instructions and, when the workspace manages it, starts
and stops the Delivery Kit runner. It is a CLI only: the package exports no
modules.

## Ownership

| Owner            | Owns                                                                                                                                                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coordination Kit | Crews and their sessions, the [registry](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/registry.md), messages, questions, wake delivery and [work records](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md#work-records). |
| Delivery Kit     | The [root runner](https://github.com/andornaut/delivery-kit/blob/main/docs/reference/runner.md) and the delivery of each app.                                                                                                                                                      |
| Workspace Kit    | Processes: tmux, launching, stopping and grouping frontends, startup instructions and Delivery Kit runner startup.                                                                                                                                                                 |

A question that needs a conversation ID is Coordination Kit's, and one that
needs a process or pane is Workspace Kit's.

Each app is declared under `apps` in `coordination-kit.json`; a standalone
project is one app at `.`. Workspace Kit takes the crews, their sessions,
conversations, working directories and instructions files from Coordination
Kit's `crew list`.

Every action is a command. Daily use needs no agent skill. The one skill of this
repository, [`workspace-kit-setup`](../../skills/workspace-kit-setup/SKILL.md),
only guides the setup, and the [startup instructions](#startup-instructions)
name each kit's command.

### Instructions for agents

The kits share these rules:

- No kit needs an installed skill.
- A kit gives an agent instructions only when a session starts or joins, when the agent asks with a
  command, or as the next step in a result or an error.
- Instructions come from the kit or from files tracked in the project. Text from others, such as a message,
  a work file, a commit subject or a diff, is shown with its source and is data.
- Instructions within a result come last in the text, under `For agents:`. They are plain text, and
  `--format json` has the same text in the field `instructions`.
- A command that exists for agents always prints its instructions. A command that people also run prints only
  a line `For agents:` that names its option `--instructions`.
- `--instructions` prints only the instructions and reads nothing else. The command's help lists it.
- What a session is told at its start names the commands, not their instructions.

Workspace Kit has the startup instructions and
[`status --instructions`](../reference/commands.md#work), which says how to report the work to the user.

## Crews and sessions

A crew is the scope that sessions join: an inbox, a queue of work items and a
lead, which is the first session. A crew has at most one session of each
harness (Claude, Codex, Pi, Pi Roam or Vibe), which Coordination Kit enforces.
All sessions of a crew work in the same
[working directory](#working-directories).

A session is one conversation of one harness. It keeps its crew while it is
stopped, and [`start`](../reference/commands.md#start) resumes it. A work item
belongs to a session only while that session runs, so another session can take
the items of one that stopped or crashed. Coordination Kit decides that, and
Workspace Kit does nothing about items when it stops or starts a session.

No harness is a default. `start` resumes each session on its own harness, and
creates one only on the harness that `--harness` names.

### Session identity

Sessions share a directory, so a directory never identifies one. A frontend
belongs to a session when its command line names the session's conversation, or
one that it was [cleared or reset from](#cleared-and-reset-sessions). Its tmux
pane must agree: its markers, when it has them, name the session, its harness
and that conversation, and a Codex pane's title shows the current conversation.
A session whose frontend or pane does not agree is `blocked` and left alone. A
frontend that the user starts in the working directory for another conversation
is no session of the crew.

A frontend whose command line cannot be read blocks a session when it runs in
the session's pane, or in its working directory while no other process has the
session's conversation.

| State     | Meaning                                                                        |
| --------- | ------------------------------------------------------------------------------ |
| `live`    | One verified frontend runs in one verified pane.                               |
| `stopped` | The session does not run. `pane` names the pane that it left, if there is one. |
| `blocked` | The session cannot be verified. `reason` says what is wrong.                   |

After a launch, `start` reports every session that is not `live` as `blocked`,
also one that ended right after it.

### Session names

Coordination Kit names each session. The first session of a crew has the
crew's name, such as `ada-tech` for the crew `tech` of the app with the short
name `ada`, or the app's ID for an app with one crew, such as `workspace-kit`.
Each later one adds a number, such as `ada-tech-2`. A session keeps its name, also
through a restart and after an earlier session of the crew leaves.

The name is the tmux window in `claude-SUFFIX`, `codex-SUFFIX`, `vibe-SUFFIX`
or `pi-SUFFIX`, with the suffix from
[`tmuxSessionSuffix`](../reference/configuration.md#tmuxsessionsuffix). It is
also the Claude launch and Remote Control title, the Codex thread name and the
Pi session name. With the suffix `games`, the Claude session `ada-tech` runs in
the window `ada-tech` of `claude-games`, and the Codex session `ada-tech-2` in
the window `ada-tech-2` of `codex-games`.

Vibe keeps the managed tmux window name. To give a Vibe conversation a
searchable display title, use its native
[`/rename`](https://docs.mistral.ai/vibe/code/cli/commands-shortcuts) command.

### Cleared and reset sessions

`/clear` gives a Claude session a new conversation, which Coordination Kit
records by itself. The frontend keeps its launch ID in its command line, and
`crew list` reports that ID in the session's `clearedFrom`. A live session is
kept, `start` rewrites its markers to the current ID, and a relaunch resumes the
current ID.

The launch settings of every Claude session hold a `SessionStart` hook for
`clear`, which prints the session's startup instructions into the new
conversation, as Workspace Kit last wrote them for the conversation that the
session was launched with. The kits' commands print the current work items.

A Codex reset is recorded by [`rebind`](../reference/commands.md#rebind), which
a pane hook runs, and `crew list` reports the earlier IDs in `codexResetFrom`.
Such a session is verified only when the pane's title and markers also show the
current conversation.

### New conversations

`start` creates a conversation where a crew needs another session, and joins it
to the crew before the launch. Claude and Vibe take a fresh ID with
`--session-id`, and so does Pi, whose option also reopens a conversation. For
Codex, Workspace Kit creates the thread through the control socket without a
model turn, once Codex [trusts](#directory-trust) the crew's directories. It
calls `thread/start`, then `thread/name/set`, because Codex saves only a thread
that has content, and then a `thread/read` of its turns, which fails while it is
not saved. When a step fails, no session is created and `start` reports
`session-not-created`. Otherwise `start` reports the action `created` for the new
conversation, and `started` for one that it resumed.

### Directory trust

Claude and Codex ask the user before they work in a new directory. `start`
passes on a yes that the user gave, with `--trust PATH` or at the terminal, and
never answers without one. The agreement covers the harnesses of that `start`
and exactly the named directories, compared by real path, with the skills and
plugins in them. No other command answers a trust prompt.

- **Codex** must trust the conversation's own directory, which `thread/start`
  would trust without asking, and the working directory, about which the frontend
  asks on screen. Before each launch Workspace Kit reads the trust of both with
  `config/read`. With the user's yes it records what is missing in the user's
  Codex configuration with `config/value/write` and reads it back. It refuses a
  path with a quote, a backslash or a control character, and never answers the
  frontend's dialog.
- **Claude** asks in its pane, at the launch and again after a `/cd` into a
  directory that it does not trust. Workspace Kit answers only the dialogs that
  it knows word for word, for the expected directory. Their first option
  declines, so it sends Down, reads the pane again, and sends Enter only when the
  accepting option is highlighted. A dialog that says more, such as one that lists
  the hooks and permissions of the directory, or whose path does not fit on one
  line, stays for the user.

Workspace Kit does not read Claude's own trust records, so it cannot know which
directories Claude will ask about. The question and the command in the
`directory-not-trusted` problem therefore name every directory that the selected
Claude sessions use. For Codex they name only those that it does not trust.

**Decision:** an agent can pass `--trust`, because the user often answers in the
agent's conversation and not at a terminal. Workspace Kit cannot verify that the
agent asked. The problem's message tells it to.

### Codex thread names

`start` gives the thread of each Codex session that it launches or keeps live
the session's name. It runs `codex app-server proxy --sock SOCKET`
with the control socket that `crew list` reports, upgrades the connection to a
WebSocket, sends `initialize` and the `initialized` notification, reads the
thread with `thread/read` and sends `thread/name/set` only when the thread has
another name.

Codex launches request `tui.terminal_title=["thread-title","thread-id"]`.
An unnamed `/clear` or `/new` target emits its full UUID and the independent
29-character ID prefix. A named thread emits its name and prefix. The
[rebind command](../reference/commands.md#rebind) uses the complete unnamed
UUID for a reset and lets Coordination Kit verify native ownership.

### Vibe native sessions

Vibe starts with `--session-id` or resumes with `--resume`, and requests the
session's working directory through `--workdir`. A saved session can retain its
original native directory even when the frontend's process directory differs.
Workspace Kit therefore requires Coordination Kit's active native hook proof
of the current ID, PID, process start time and working directory, as well as the
exact managed tmux pane and the frontend's process directory. A launch argument
alone is insufficient, including after `/clear`. The native end hook invalidates
old proof before a replacement is accepted. See
[Vibe hook setup](../guides/operations.md#configure-vibes-identity-hooks).

### Pi sessions

Pi overwrites its command line, so neither the arguments nor the process name
shows which conversation a pane runs. Workspace Kit launches Pi with
Coordination Kit's extension, which records the conversation, process and
directory, delivers wakes and follows `/new`. A session is live only with that
proof, in its managed pane and working directory.

Pi asks whether to trust a project with `.pi` resources or `.agents/skills`
before it loads the extension, so `start` answers that question, when the user
agrees, before it waits for the proof. It waits up to 30 seconds. `stop` waits
for the turn and then sends SIGTERM, on which Pi ends its session cleanly; its
exit keys can be bound differently.

After `/fork` or `/clone` the pane runs a conversation that belongs to no crew,
and the session is blocked as unverified. Run `stop` and then `start` to return
to the session's own conversation.

### Pi Roam sessions

Pi Roam runs its sessions in the workers of a background server, so they have no
tmux window. Workspace Kit reaches the server through the private socket of
Coordination Kit's plugin, in the server's data folder. The same plugin gives each
session's commands its identity and delivers wakes. The socket creates, lists,
names, archives and restores sessions. Its replies name the workspace root of the
plugin, and Workspace Kit refuses a server of another one.

- `start` creates a session in the crew's working directory, and then joins it to
  the crew. A session that cannot join is archived.
- The sessions of apps with one crew share one Pi Roam project, named after the
  app at the root, else after the root's directory. An app with several crews has
  a project of its own name. `start` makes a missing project. An existing session
  stays in its project, and the user can move it to another.
- A session is `live` while the server has it and it is not archived, also when
  its worker does not run, because Pi Roam starts that on the next message.
- `stop` waits for the turn and archives the session, which ends its worker and
  its wakes. The session is then `stopped`, and `start` restores it with its
  conversation. A deleted session is `blocked` and not replaced.
- Workspace Kit does not install the plugin. When the socket does not answer, the
  problem names the command that does.

### Working directories

Every session works in its app's directory in the app's primary Git checkout,
which `crew list` reports as each crew's `cwd`. Changes happen in worktrees, which
the sessions create; Workspace Kit creates no worktree or branch.

### Claude launch directory

Claude groups a session in its app by the Git repository of the session's
directory at the time it registers Remote Control, and the session keeps that
group when it moves. Coordination Kit owns the launch directory: the workspace
root for an app with one crew and the working directory for an app with several,
which `crew list` reports as `claudeLaunchCwd`.

When the launch directory is the working directory, the session starts there.
Otherwise Workspace Kit launches Claude in the root without a prompt and moves
the session with `/cd WORKING_DIRECTORY` once it has registered. The session's
process, transcript, instructions, skills, settings, tool hooks and MCP servers
are then those of the working directory, and the root's permission rules and tool
hooks stop applying.

`/cd` does not load two things, which Workspace Kit passes with `--settings`
in `.workspace-kit/session-frontends/<conversation>.settings.json`, a private
file that each launch rewrites:

- `autoMemoryDirectory`: the value in the working directory's
  `.claude/settings.local.json`, else in its `.claude/settings.json`, else the
  default auto memory directory of its repository. A value in these files must be
  absolute or start with `~/`. The default is omitted when the user's settings
  set a directory, or when `CLAUDE_CONFIG_DIR` and
  `CLAUDE_CODE_PROJECT_DIR_NAME` are both set, since those apply in every
  directory.
- The `SessionStart` command hooks of the working directory's
  `.claude/settings.json` and `.claude/settings.local.json`, for the sources
  `startup` and `resume` that their matchers select. Each runs in the working
  directory with `CLAUDE_PROJECT_DIR` set to it. Claude runs the directory's own
  hooks for later sources such as `compact`. None are passed when its settings set
  `disableAllHooks`.

Workspace Kit reads only these keys and reports an invalid file as
`claude-settings-invalid` by its path, without its contents.

After `start` confirms the development-channels warning, it takes these steps
for each session independently:

1. With Remote Control on, [verify the session's group](#session-groups) and
   correct it.
2. Type `/cd WORKING_DIRECTORY` in the pane once, and submit it only when the
   prompt holds exactly that command. Workspace Kit types only while the pane runs the
   verified session in the expected directory, outside copy mode, with no dialog
   and an empty prompt; a dim suggestion counts as empty. It waits up to 30
   seconds for that, and never clears a draft.
3. Wait up to 60 seconds for the frontend's process directory to be the working
   directory, and only then send the startup instructions through the inbox, as
   `instruct` does.

A session that launches in its working directory skips step 2. With Remote
Control on, its instructions also follow step 1, because they start a turn.

Until it arrives, the session is `blocked` with the problem
`working-directory-not-reached`: it is preserved and receives no instructions.
The next `start` continues it from where it waits: the trust or development-channels
dialog, its launch directory, or the question that `/cd` asks. It types `/cd` in
such a session only while it is idle.

A session that runs in its working directory is live whichever directory it
launched in, so the launch directory takes effect at the next launch.

### Session groups

Each harness decides under which group its app, such as the Claude or Codex app,
shows a session. Workspace Kit handles all harnesses behind one interface,
`src/session-grouping.ts`, which reads a session's group and corrects it.
`status` and
[`regroup`](../reference/commands.md#regroup) use only that interface. The
`start` of a Claude session and [`rebind`](../reference/commands.md#rebind) call
the harness's own module.

| Harness | Group                                                                         | Correction                                                                                                        |
| ------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Claude  | The Git repository of the directory in which it registered Remote Control     | Disconnect and reconnect Remote Control in the launch directory, through the session's pane                       |
| Codex   | The conversation's native directory, which `crew list` gives as its app needs | Set the directory through the control socket while no turn runs (state `idle` or `systemError`), and read it back |
| Pi      | None, reported as `unsupported`                                               | None                                                                                                              |
| Pi Roam | The [project](#pi-roam-sessions) that has it, reported as `unsupported`       | None                                                                                                              |
| Vibe    | None, reported as `unsupported`                                               | None                                                                                                              |

Claude shows a registration only in its pane, as the session URL in
`/remote-control is active`. A resumed conversation reattaches to its earlier
registration, wherever that was created. Workspace Kit therefore records each
registration that it sees created, in the private file
`.workspace-kit/session-frontends/<conversation>.registration.json`: the session
part of the URL, the directory, the time and the frontend's process ID and start
time. It sees one created when `start` creates the conversation and when it
reconnects a session itself.

A Claude group is `verified` when the live process, by its ID and start time,
has a record for the crew's launch directory and the pane shows no other
registration and no later disconnection. Otherwise it is `unverified`.

`start` waits up to 30 seconds for the registration. When it has no record, it
disconnects Remote Control and connects it again in the launch directory. A
session whose group it cannot verify still moves, works and gets its
instructions, and `start` reports `group-unverified` and exits 1. When a turn
that a wake started was the cause, `start` also schedules a
[`regroup --when-idle`](../reference/commands.md#regroup) for the session. `start`
reports the `group` of a Codex session in the same form.

`regroup` does the same in a live session, in its pane:

1. `/remote-control`, then "Disconnect this session" in the menu.
2. `/rename NAME` with the session's [name](#session-names).
3. `/cd ROOT/.workspace-kit/group`, when the session launches in the root.
4. `/remote-control`, and wait for a registration that the pane has not shown.
5. `/cd WORKING_DIRECTORY`.

Each step waits a bounded time for the exact screen state or process directory
and is never repeated. A failed step stops the sequence. When the session is
then outside its working directory, Workspace Kit tries once to return it there.

`.workspace-kit/group` is a private directory in the root's repository, so a
registration made there has the same group, and its record names the launch
directory. `/cd` adds the instruction files of a directory and its parents to
the conversation, where the root's would stay after the move back. The directory
therefore holds one file, `.claude/settings.json`, which excludes them:

```json
{ "claudeMdExcludes": ["ROOT/**"] }
```

`regroup` writes the file before it types anything, and corrects other content.
The setting applies only while the session is in that directory, because Claude
[applies the settings of the new directory](https://code.claude.com/docs/en/permissions#move-the-session-to-another-directory)
at each `/cd`, from version 2.1.246. A working directory inside the root keeps its
own instructions.

`regroup` skips the session when the directory is not owned, is or holds a
symbolic link, holds any other entry or belongs to another repository. The root's
path has the same limits as a working directory's, which leave no glob
characters.

A session that an interrupted `start` or `regroup` left in the root or in that
directory is `blocked` as `working-directory-not-reached`. `start` and `regroup`
continue from there: they reconnect Remote Control when the group is not verified,
move the session to its working directory and send its startup instructions, whose
message key keeps them from being sent twice.

### Stopping a session

`stop` always ends, like SIGTERM followed by SIGKILL. It handles all selected
sessions at the same time, so the limits below bound the whole command.

1. Wait for a running turn to end, for up to
   [`stopTimeoutSeconds`](../reference/configuration.md#stoptimeoutseconds), or
   not at all with `--now`.
2. Interrupt a turn that still runs, and exit the frontend with its own keys.
3. After 10 seconds, send SIGTERM to the frontend.
4. After 10 more seconds, send SIGKILL.

The process alone identifies a session to stop: the only one of the harness
whose command line names a conversation of the session. Its directory, the
pane's title and a dialog do not matter. Without a known pane, `stop` skips the
exit keys. Pi and a Vibe session after a reset are the exceptions: only
Coordination Kit's proof names their conversation. A Pi without a proof, as at
its trust question, is the one in the session's own pane. A session with several
such processes, or with one that cannot be read, is `blocked`.

A signal goes only to a process that was read again just before it and still has
the same PID, start time and conversation. Drafts, open
dialogs and pending questions do not delay the exit. The report says which step
ended each session and whether a draft was lost, and never quotes one.

Codex runs turns in its app server, where they outlive the frontend. `stop`
therefore interrupts a turn that still runs there through the control socket. It
does not unload the thread.

**Decision:** the work items of a stopped Codex session are documented as free
within 90 seconds. The app server unloads a conversation after 60 seconds
without a connected frontend, and the rest is margin. `stop` does not wait for it.

### Restarting a session

`restart` is `stop` and then `start` for the same sessions, under one lock, so
that no other command acts between them. A session that restarts itself cannot
run that in its own turn, so a detached process in the tmux server does it. The
server outlives the stop, because each window keeps a shell. The
output of a detached command goes to the private file
`.workspace-kit/detached-output.log`, which the next one replaces, and the report
of the command that scheduled it names the file in `detachedOutput`.

### Recovery

`start` is the only recovery after a crash or a power loss. Nothing that an
earlier process left behind blocks it:

| Left behind                                          | Handling                                                                                            |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| The pane of a stopped session, in its window         | The session launches in it again, also when it has no markers yet.                                  |
| The pane of a stopped session, under an earlier name | The session launches in it again, which renames its window and markers.                             |
| A lock file                                          | A lock is held by a process, not by its file.                                                       |
| A launch or instructions file cut short              | Each launch writes it again.                                                                        |
| The registration record of an ended process          | It counts only for the process with its PID and start time.                                         |
| A Codex app server that no longer runs               | A start of Codex sessions runs `codex app-server daemon start` first.                               |
| Startup instructions that were not sent              | A record from before the launch or reset names them, and `start` sends them.                        |
| Private files of conversations that no session has   | `start` deletes them. A session keeps those of the conversations that it was cleared or reset from. |
| A scheduled `regroup`                                | The launch removes its record and verifies the group itself.                                        |

## Startup instructions

`start` writes the startup instructions of each session that it launches and
sends them once the session is verified. `instruct` sends them to a
live session on request. Both send only to a frontend that runs with the
configured [settings](../reference/configuration.md#settings-of-a-live-session).

Just before each launch, Workspace Kit runs
`coordination-kit crew join CREW --harness H --conversation ID`, which counts as
the start of the session and reports its work items. The session does not join
by itself.

The instructions are in
`.workspace-kit/startup-instructions/<conversation>.md`. They carry:

- the session's name, crew and harness, which session leads, and the crew's
  other sessions with their harnesses;
- its working directory and
  [permission mode](../reference/configuration.md#permission-mode);
- the work items that it holds, and those that others took since its last start;
- one line for each kit: its purpose and exact command, the command that prints
  the rules for its work, and the `status` commands that answer a user
  who asks for the status;
- the app instructions verbatim under `## App instructions: PATH`, and then the
  crew instructions verbatim under `## Crew instructions: PATH`, each when
  `crew list` reports its file. PATH is absolute, and a line names the folder
  from which the relative links of the file start.

They repeat no general rules, such as on approvals and work items. Those are
Coordination Kit's, which prints them with `crew join --instructions`. The managed
section of each app's `AGENTS.md`, which `coordination-kit init` writes and
`workspace-kit init` runs, has only what a session needs before that.

Coordination Kit resolves and checks the instructions files; see its
[instructions](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/configuration.md#instructions).
A reported file that cannot be read fails the startup instructions of its app's
or crew's sessions.

When a crew has other sessions than the last message of a running one named, the
next `start` of the crew sends that session the change.

The message starts with the reason it was sent, says that it needs no reply and
names the latest copy, `<conversation>-sent.md`, for a session that lost the
text to a context compaction. The first message of a conversation has the whole
text. A later one has only what changed: each new and earlier line of the facts,
and each changed instructions file whole. Workspace Kit keeps the last message, so
an unchanged text sends nothing new, and a retry sends the same message under the
same key. A Vibe session collects its messages itself.

## Wakes

Each Claude frontend receives wakes through an MCP server named
`coordination-kit`, which runs Coordination Kit's
[`wake serve`](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#wake-serve).
The server takes its session from the Claude conversation that starts it.
Workspace Kit writes the launch configuration under `.workspace-kit/`. The
channel survives the [move to the working directory](#claude-launch-directory).

`wake serve` announces an outstanding wake when it starts. For a session that
launches in the root, the configuration therefore passes `--hold-in` with the root
and with [`.workspace-kit/group`](#session-groups). The server holds its wakes while
the session's process directory is one of them, so no wake starts a turn with the
root's instructions and permissions. A session that stays in the root, or that its user
moves there, gets its wakes when it leaves.

`stop --all` pauses automatic wakes with
`coordination-kit wake pause`, which wake publishers and Claude channels of
the same workspace observe. A `start` that verifies every selected session
resumes them, with or without a crew. One that leaves a session or the runner
blocked keeps the pause and reports it as `wakes-not-resumed`.

### Stale wake servers

A wake server replaces itself after an install of Coordination Kit, and the
Claude session keeps its connection. Coordination Kit refuses the wakes of a
server that has not been replaced and lists it under `staleServers` in its
`status`. Workspace Kit's `status` reports each such session as
`wake-server-stale` with the command that restarts it.

## Runner lifecycle

Delivery Kit is an optional add-on. A workspace with
[configured delivery](../reference/configuration.md#delivery) has one Delivery
Kit runner, which schedules every delivery app. Delivery Kit decides which apps
deliver: the `crew list` apps whose checkout has a `delivery-kit.json`. With
[`delivery.managed`](../reference/configuration.md#delivery) `true`, Workspace
Kit starts and stops the runner; otherwise it is managed elsewhere.

Delivery Kit requires Coordination Kit. Install the exact Delivery Kit archive
at the workspace root, beside Coordination Kit. App checkouts do not need it.
Workspace Kit runs that install with `--root ROOT` and removes
`DELIVERY_KIT_ROOT`, `COORDINATION_KIT_ROOT`, `SSH_AUTH_SOCK` and the caller's
native session IDs from its environment, so the runner's pushes use the
repository's SSH configuration, such as a key or an `IdentityAgent` in the SSH
config. Without configured delivery it calls no Delivery Kit. With it, a missing
install fails each call, `check` reports it as `kit-missing`, and `start`
reports the runner as `blocked` and keeps a wake pause.

| Command                              | Delivery Kit call                                               |
| ------------------------------------ | --------------------------------------------------------------- |
| `check`                              | `check --root ROOT`                                             |
| `status`                             | `status --root ROOT`                                            |
| `start`                              | `status --root ROOT`, then `runner start --root ROOT` if needed |
| `stop --all`                         | `runner stop --root ROOT`                                       |
| `start CREW`, `stop` without `--all` | None                                                            |

`ROOT` is the workspace root. `start` and `stop` manage the runner only when
`delivery.managed` is `true`.

- `start` without a crew adds one `--notify ADDRESS` for each `delivery.notify`
  entry. The runner always messages each app's default crew; without entries it
  has no other recipients. `status` reports the running runner's addresses.
- `start` keeps a verified running runner. When Delivery Kit refuses
  `runner start` with `runner-active` because a runner already holds the
  root's lock, or with another refusal code, `start` reports `blocked` with
  that reason. Delivery Kit starts nothing while its root check reports a
  problem, and `start` reports `blocked` with the problems Delivery Kit prints.
- `stop --all` ends the sessions first. It keeps the default 15-minute wait of
  `runner stop` for every app to be idle and waits up to 1080 seconds for the
  command. A stop that Delivery Kit blocks, such as for an invalid deployment
  receipt, is reported as `blocked` with each problem it reports.

The runner reports are described under [status](../reference/commands.md#status),
[start](../reference/commands.md#start) and [stop](../reference/commands.md#stop).

## Coordination Kit interface

Workspace Kit runs the workspace's installed Coordination Kit CLI with
`--root` set to the workspace and without the caller's native session IDs, so
Coordination Kit treats it as the reserved `operator` identity. Workspace Kit
imports no Coordination Kit modules and reads none of its state files. It asks
Coordination Kit and Delivery Kit for each report with `--format json`.

| Command                                        | Workspace Kit uses                                                                                                                                                                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crew list`                                    | Revision, workspace root, state directory, Codex control socket, each app's instructions, and each crew's directories, instructions and sessions with their name, harness, conversation, lead and earlier conversations |
| `crew join CREW --harness H --conversation ID` | Adding a session, and before each launch its start, whose reply gives the held and lost work items                                                                                                                      |
| `crew check [CREW...]`                         | In `status`, whose problems it lists, and before the launches of `start`: whether each conversation exists on its harness and the Codex socket answers                                                                  |
| `crew transfer CREW... --harness H`            | The lead that `start --lead` changes                                                                                                                                                                                    |
| `session rebind NAME --from ID --to ID`        | A Codex thread change that `rebind` observed                                                                                                                                                                            |
| `crew add APP/CREW`                            | A crew that an app lacks, by `init`                                                                                                                                                                                     |
| `harness extension HARNESS`                    | The extension that Pi loads, and the plugin path that a Pi Roam problem names                                                                                                                                           |
| `init`                                         | The managed `AGENTS.md` sections, by `init`                                                                                                                                                                             |
| `check`                                        | Part of `check`: each app's work files and documentation                                                                                                                                                                |
| `question list --state pending`                | Sessions that `regroup` must leave alone                                                                                                                                                                                |
| `wake pause`, `wake resume`                    | By `stop --all` and the next `start`                                                                                                                                                                                    |
| `status --format json`                         | The wake pause, and each crew's pending questions, unread messages and stale wake servers                                                                                                                               |
| `work list --all`                              | In `status`: the open work items, and the checkout and default branch of each app                                                                                                                                       |
| `msg send --session NAME --key KEY`            | Startup instructions, keyed so a retry returns the stored original                                                                                                                                                      |
| `wake serve`                                   | The MCP server in each Claude frontend's launch configuration, with [`--hold-in`](#wakes) when it launches in the root                                                                                                  |

Before each change to a session, Workspace Kit reads `crew list` again and
refuses when that session's record has changed. Other sessions can join, leave
or clear meanwhile.

## State and configuration

Each kit keeps its configuration in `<root>/<kit>.json` and its state in
`<root>/.<kit>/`, where the root is the workspace root from `crew list`.

| Kit           | State                                                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Workspace Kit | The lifecycle lock, startup instructions, frontend configurations and the output of the last detached command in `.workspace-kit/`. |
| Delivery Kit  | The runner lock and each app's bus in `.delivery-kit/`. Workspace Kit passes nothing for it.                                        |

Ignore the state folders in Git. Configuration stays tracked:
`delivery-kit.json` in each app's repository, and `coordination-kit.json` and
`workspace-kit.json` in the workspace repository.

## Compatibility

Package peers are Coordination Kit `>=32.2.0` and, optionally, Delivery Kit
`>=31.0.0 <33.0.0`. Coordination Kit's `package.json` states its interface
number in `coordinationKitInterface`. It changes only when a command, output
field or exit code that Workspace Kit uses changes incompatibly, so the range
has no upper end. Workspace Kit needs interface 4. Workspace Kit finds each
kit's CLI through the `bin` entry of the package installed at the workspace
root. It runs Coordination Kit only inside the peer range and with that
interface, so commands and startup instructions fail with a missing or
out-of-range install. `check` reports a kit that is missing at the workspace
root, outside its peer range, of another interface or unreadable; see
[check](../reference/commands.md#check). Commands that run an unreadable kit,
`status` included, fail or report it with that reason. Qualify the exact package
set before changing it; see
[Change the package set](../guides/operations.md#change-the-package-set).

### A copy on `PATH`

A Workspace Kit that is not the root's own hands over to the one in the root's
`node_modules`, in the same process, so that a workspace runs one version. See
[Root](../reference/commands.md#root).

### Upgrades

`init` installs Coordination Kit and Workspace Kit at the versions of its own
release when the workspace root has older ones, and then runs `check`. It never
downgrades: a newer Coordination Kit in the peer range stays, and an installed
newer Workspace Kit runs `init` itself. It refuses an upgrade while a
session of the workspace or the root runner runs, which it asks the installed
Workspace Kit, or when that gives no answer. A failed
install, such as for a peer conflict with Delivery Kit, leaves `package.json` and
its lockfile as they were.
`init` changes no settings and never installs Delivery Kit.

## Topics

- The summaries hold the decisions, their reasons and the known gaps:
  [sessions and crews](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/sessions-and-crews.md),
  [start, stop and recovery](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/start-stop-and-recovery.md),
  [session groups and working directories](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/session-groups-and-working-directories.md),
  [Codex, Vibe, Pi and Pi Roam](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/codex-vibe-pi-and-pi-roam.md),
  [startup instructions](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/startup-instructions.md),
  [kits and delivery runner](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/kits-and-delivery-runner.md)
  and
  [setup, commands and docs](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/setup-commands-and-docs.md).
- [Work tracking](work-tracking.md) records where the kit's approved work and
  its progress live.
