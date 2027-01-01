# Architecture

Coordination Kit tracks agent sessions, requests and outcomes. Claude Code, Codex, Grok Build, Vibe and Pi run
in tmux. Pi Roam runs on a server. Projects use Git and can add
[Delivery Kit](https://github.com/andornaut/delivery-kit) to manage pushes and deployments.

## Model

| Concept   | Definition                                                                                                                                                                                                                         | Topic                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Workspace | The projects that one `coordination-kit.json` lists, with one registry and one store. Its directory is the root. Most workspaces have one project.                                                                                 | [configuration](../reference/configuration.md)             |
| Project   | A directory inside a Git checkout, with its own work files: a repository, or a part of one. One, by default that at `.`, is the [coordinator](../reference/configuration.md#coordinator), whose sessions administer the workspace. | [coordination](coordination.md)                            |
| Role      | What sessions of a project are responsible for, such as `build` or `review`, with its own messages, work items and instructions. A project has one default role without a name, or several named ones.                             | [coordination](coordination.md)                            |
| Address   | `PROJECT` or `PROJECT/ROLE`: where a session works and where a message goes. A one-off session adds `/task-N` or `/WORK_ID`. Unique among the user's workspaces on a machine.                                                      | [addresses](../reference/commands.md#addresses)            |
| Session   | One conversation of one harness: Claude, Codex, Grok, Pi, Pi Roam or Vibe. It works at one address, which has at most one session per harness. A plain shell is the operator.                                                      | [registry](registry.md)                                    |
| Lead      | Gets its address's messages: the first to join, unless `session lead` or `session start --lead` chose another harness. Item messages go to the item's assignee instead.                                                            | [registry](registry.md)                                    |
| Registry  | The sessions of each address, each a harness and a conversation.                                                                                                                                                                   | [registry](registry.md)                                    |
| Store     | The append-only journal, outside Git, of messages, questions, decisions, sessions and work transitions.                                                                                                                            | [messages](messages.md), [work protocol](work-protocol.md) |
| Message   | A text that the recipient takes and closes once handled.                                                                                                                                                                           | [messages](messages.md)                                    |
| Wake      | A notice without a payload that prompts a session to read its messages.                                                                                                                                                            | [messages](messages.md)                                    |
| Work item | `PROJECT:WORK_ID`, normally described by a tracked work file. The store records its progress.                                                                                                                                      | [work protocol](work-protocol.md)                          |

```text
workspace                          the folder with coordination-kit.json
├── project dash      path .       one role without a name
│   └── address dash
│       ├── session dash (claude)  lead
│       └── session dash (codex)
└── project shop      path ../shop two roles
    ├── address shop/build
    │   └── session shop/build (claude)   lead
    └── address shop/review
        └── session shop/review (codex)   lead
```

## Where records live

| Record                                                                                | Location                                                                  | Why                                                                                                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `coordination-kit.json`, role instructions, work files and their decisions            | Tracked in Git                                                            | They are the lasting record of what was decided, where a later agent can read the project's history |
| Messages, wakes, questions, sessions, the registry, work transitions and launch files | The ignored `.coordination-kit/` directory of the root's primary checkout | Each clone keeps its own session state, messages and work history                                   |
| Which workspace a project outside the root's checkout belongs to                      | The `projects` of the workspace's `coordination-kit.json`                 | One place says it, and a public repository does not name the others                                 |

A project that sets `workSync` also shares its work records with its other clones on a
[journal branch](../reference/work-files.md#journal-branch). See
[state](../reference/configuration.md#state) for the files.

The kit reads its settings only from its own JSON files, never from prose.

## Boundaries

- **Delivery.** Coordination Kit records no deployment: an item is done once `work close` sees it released.
  [Delivery Kit](../guides/delivery.md) is an optional add-on with its own configuration and state. It reads the
  projects through `session list`, reads their work files and sends notices with
  `msg send --from NAME --key KEY`. Coordination Kit starts and stops its runner when `launch.delivery.managed`
  says so, and reads its state only through its CLI. It removes the SSH agent, the kit roots
  and the caller's session IDs from the runner's environment, so pushes use the repository's SSH configuration.
- **Compatibility.** Delivery Kit uses only what the numbered [interface](../reference/commands.md#interface)
  lists. The kit accepts the Delivery Kit versions `>=0.38.0 <0.39.0`, which `check` verifies.
- **Git changes and trust.** The kit commits only to the work sync journal branch.
  [`work new`](../reference/commands.md#work-new) creates a branch and worktree for an item that
  requires a pull request. You or your agent commit the work file. Only a person merges the pull request.
  Directory trust requires your approval.

## Source layers

`src/` is layered, and a module imports only from its own layer or a lower one:

```text
src/*.ts       the processes: bin.ts with cli.ts, connect.ts, grok.ts and vibe.ts
commands/      options, parsing and output of each command
status/ work/  the status report; work verbs, summaries and Git sync
store/         the journal, its projections, messages, questions, wakes
launch/        tmux, processes, trust, startup instructions, groups, the runner
adapters/      Claude, Codex, Grok, Vibe and forge transports, wake files
workfiles/     the work-file convention and its checks
registry/      sessions, locked updates, resolution
service/       the wake service, which knows no sessions or messages
core/          configuration, addresses, files, locks, Git reads
```

`launch/` handles processes and panes, and everything else handles records. ESLint keeps the two apart:

- only `commands/` imports `launch/`, and only through `launch/index.ts`;
- `launch/` imports only `core/`, `service/`, `registry/` and `adapters/`. Joins, messages, wakes and work reach it through
  the `Coordination` interface in `launch/coordination.ts`, which `commands/` supplies. `status/` in turn gets
  what `launch/` observed as data.

A question that needs a conversation ID belongs to the records, and one that needs a process or a pane to
`launch/`. [Development](../guides/development.md#source-layout) lists the layers' contents and the other
import rules.

## Launch

This part gives the reasons behind the [commands that run sessions](../reference/commands.md#run-sessions).

### Session identity

Sessions share a directory, so a directory never identifies one. A frontend belongs to a session when its
command line names the session's conversation, or one that it was cleared or reset from. Its tmux pane must
agree: its markers name the session, its harness and that conversation, and a Codex pane's title shows the
current one. A session whose frontend or pane does not agree is `blocked` and left alone. A frontend that the
user starts in the same directory for another conversation is no session.

Workspaces can share a tmux session, so the name of a window or a tmux session identifies nothing either. A pane without
the session's conversation, in its markers or its frontend, is another's, also a dead one of the same name.

A frontend whose command line cannot be read blocks a session when it runs in the session's pane, or in its
working directory while no other process has the session's conversation.

The session's title is the [base](../reference/commands.md#sessions) of its role, without its harness: its tmux
window in the [tmux session](../reference/configuration.md#launch) of its harness, the Claude launch and Remote
Control title, the Codex thread name, and the Pi and Pi Roam session name. Sessions of a role share it, each in its
harness's tmux session or Pi Roam server. `session start` corrects the window, Codex and Pi Roam titles of running
sessions too. Claude and Pi take theirs only at a launch. Vibe's conversation gets it when it is created, and Grok's none.

Pi overwrites its command line, so the kit's extension records the conversation, process and directory. That names the
session's frontend in a pane without markers too, as in a Pi that the user opened and that joined. After
`/fork` or `/clone` the pane runs a conversation that has no address, and the session is blocked until it is
stopped and started again.

### Cleared, reset and new conversations

After `/clear` a Claude frontend keeps its launch ID in its command line, which the registry has in
`clearedFrom`. The launch settings of every Claude session hold a `SessionStart` hook for `clear`, which prints
the session's startup instructions into the new conversation and, in the background, moves the session to it. One for
`resume` moves it back when the user reopens a conversation that it left. After
`/new`, the Pi extension moves the session and gives the new one the name of the earlier one. Vibe passes the
environment of its launch to its shell also after `/clear`, so the session keeps the ID there while it runs. Vibe
notes the new conversation as `cleared_into` in the saved `meta.json` of the earlier one, and the next launch follows
that. No command of Vibe prints it. After `/new` or `/fork` in Grok, the first command of the new conversation
moves the session, when Grok lists that conversation for the process that was launched with the earlier one. A Codex reset is observed by a hook on the pane's
title, which runs [`session observe`](../reference/commands.md#session-observe): an unnamed new thread shows its
full UUID there, because launches request `tui.terminal_title=["thread-title","thread-id"]`.

Claude, Grok, Vibe and Pi take a fresh ID on the command line, so a new session is registered before its launch. For
Codex the kit creates the thread through the control socket without a model turn, once the directories are
trusted. It calls `thread/start`, then `thread/name/set`, because Codex saves only a thread that has content,
and then a `thread/read` of its turns, which fails while it is not saved.

### Directory trust

Claude, Codex, Grok, Pi and Vibe ask the user before they work in a new directory. The kit passes on a yes that the user gave,
at the terminal, with `--trust PATH` or in advance with [`trustedParents`](../reference/configuration.md#user-configuration),
and never answers without one. It covers the harnesses of that start and
exactly the named directories, or those below a trusted parent, by real path, with the skills and plugins in them.

- **Codex** would trust the directory of `thread/start` without asking. So before each launch the kit reads the
  trust of the thread's directory and the working directory with `config/read`, records a missing one with
  `config/value/write` after the user's yes, and reads it back.
- **Claude** asks in its pane, at the launch and after a `/cd`. The kit answers only the dialogs that it knows
  word for word, for the expected directory, also when a narrow pane wraps its path. A low pane cuts the path in the
  middle and gives the number of hidden characters: both ends and the length must then match. The kit sends Enter only when the accepting option is highlighted. A
  dialog that says more, such as one that lists hooks and permissions, stays for the user. Claude's trust
  records are not read, so the question names every directory of the selected Claude sessions.
- **Vibe** asks in its pane, in one of two dialogs. The kit answers neither. With the user's yes it launches Vibe with
  `--trust`, which Vibe does not save.
- **Grok** asks in its pane. The kit does not answer, and launches it with `--trust` after the user's yes.

**Decision:** an agent can pass `--trust`, because the user often answers in the agent's conversation and not at a
terminal. The kit cannot verify that the agent asked. The message of `directory-not-trusted` tells it to.

### Working and launch directories

Every session works in its project's directory. The Claude and Codex apps group sessions by a directory of their own,
though, and every session should appear under its workspace, as in tmux. So Claude sessions launch in the root, and Codex
conversations are saved there. `session list` gives the root as `claudeLaunchCwd` and `codexNativeCwd`.

Claude moves from the root with `/cd WORKING_DIRECTORY`, after attempting Remote Control registration
there when that setting is on. Its process, instructions, skills, settings and tool hooks are then those of the
working directory. `/cd` does not load two things, which the kit passes with `--settings` in a private
file that each launch rewrites:

- `autoMemoryDirectory`, from the working directory's settings, else the default of its repository;
- the `SessionStart` command hooks of the working directory for `startup` and `resume`. Each runs there with
  `CLAUDE_PROJECT_DIR` set to it.

The kit types only while the pane runs the verified session in the expected directory, outside copy mode, with
no dialog and an empty prompt. It never clears a draft. Until the session arrives it is `blocked` with
`working-directory-not-reached` and gets no instructions, and the next `session start` continues from where it
waits.

### Session groups

| Harness           | Group in its app                                                       | Correction                                                                        |
| ----------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Claude            | The Git repository of the directory where it registered Remote Control | Disconnect and reconnect Remote Control in the root's repository                  |
| Codex             | The conversation's native directory                                    | Set the directory through the control socket while no turn runs, and read it back |
| Pi Roam           | The Pi Roam project that has it. New sessions of a workspace share one | None: the user may move a session                                                 |
| Grok, Pi and Vibe | None                                                                   | None                                                                              |

Claude shows a registration only in its pane, and a resumed conversation reattaches to its earlier one,
wherever that was made. So the kit records each registration that it sees created, with the directory and the
frontend's process ID and start time. A Claude group is `verified` when the live process has a record for the
launch directory and the pane shows no other registration and no later disconnection. A session whose group
cannot be verified still works, and is reported as `group-unverified`.

`session regroup` works in the pane: it disconnects, moves with `/cd`, reconnects, renames
and moves back. Each step waits a bounded time for the exact screen or directory and is never repeated, and a
failed step stops the sequence, except the rename, which is reported. It moves to `.coordination-kit/launch/group`, a private directory in
the repository of the root. `/cd` adds the instruction files of a directory to the conversation for good, and the one
file there, `.claude/settings.json`, excludes the root's with `claudeMdExcludes`.

### Pi Roam

Pi Roam runs its sessions in the workers of a background server, so they have no window. The kit reaches the
server through the private socket of [its plugin](../guides/run-sessions.md#set-up-pi-roam), which creates,
lists, names, archives and restores sessions of every workspace. Socket `list`, not the connection to the wake service, determines
liveness: `idle` and `working` are live, including an idle session whose worker is not running, because the next
message starts that. `archived` is stopped, while `missing`, an unknown state or an unreadable reply is blocked.
Stopping archives a session, and a missing session is not replaced.

One plugin serves every workspace of a server, and they upgrade at different times. So every answer has a protocol
number (`extensions/pi-roam/protocol.ts`), which only an incompatible change of the operations raises, and the version of
the plugin. The kit refuses another protocol: an older plugin has to be replaced, and a newer one needs a newer kit in
this workspace. `check` and `status` warn when only the release differs, with the same advice.

Only the worker of a session can read the list of its requests, and asking an idle session starts its worker. So the
plugin reads the Inbox of the server's owner, as the owner, for the sessions that wait for the user. An archive closes
what a session asked, so `session stop` waits for the answer.

### Stopping

`session stop`, `session restart` and `session regroup` check sessions every 2 seconds without holding the
lifecycle lock (`src/launch/sessions/idle.ts`). They check idle sessions again under the lock before acting.
Only `session stop --all` waits for every session to be idle. Codex is idle when neither its pane nor the app
server has an active turn. If the app server doesn't answer, the pane decides. The server of a Pi Roam session says
whether it is idle.

`session stop` then ends the idle sessions, for all at the same time. It archives a Pi Roam session, which the server
refuses without `--now` when a turn began meanwhile: then the kit waits again. The other sessions have a process:

1. Exit the frontend with its own keys. Pi and Grok get SIGTERM instead, because Pi's keys can be bound differently and
   the kit presses no key in Grok. With `--now`, interrupt a running turn first. Without it, a session whose turn begins
   before the exit is waited for again.
2. After 10 seconds send SIGTERM, and after 10 more SIGKILL.
3. Close the dead pane, and with it its window. `session restart` keeps it for the start.

The process alone identifies such a session, and a signal goes only to one that was read again just before
and has the same PID, start time and conversation. With `--now`, drafts, dialogs and pending questions do not delay the
exit; the report says when a draft was lost and never quotes it.

Codex runs turns in its app server, where they outlive the frontend, so `--now` interrupts a turn there through the
control socket. The server unloads the thread only some time after the frontend ended, so the stop is recorded, and the
session counts as stopped at once.

A session that stops or restarts itself cannot do that in its own turn, so a detached process in the tmux server
does it. The process goes on when the stop closes the server's last window. It starts last, after the other
sessions, so neither process waits for the lock or the turn of the other. After a `session restart --all`
it also resumes the wakes.

### Recovery

`session start` is the only recovery after a crash or a power loss. Nothing that an earlier process left blocks it:

| Left behind                                        | Handling                                                               |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| The pane of a stopped session                      | The session launches in it again, also under an earlier name           |
| A lock file                                        | A lock is held by a process, not by its file                           |
| A launch or instructions file cut short            | Each launch writes it again                                            |
| The registration record of an ended process        | It counts only for the process with its PID and start time             |
| A Codex app server that no longer runs             | A start of Codex sessions starts it first                              |
| Startup instructions that were not sent            | A record from before the launch or reset names them, and they are sent |
| Private files of conversations that no session has | They are deleted                                                       |
| A scheduled regroup                                | The launch removes its record and verifies the group itself            |

### Startup instructions

A launch joins the session, so it does not join by itself, and sends its startup instructions as a message
once it is verified. They have the facts of the session (name, address, lead, the other sessions there, working
directory, permission mode, items held and lost), the commands of the kits, and then the project and role
[instructions](../reference/configuration.md#instructions) verbatim. They repeat no general rules, which
`instructions show work` prints.

The first message of a conversation has the whole text, and a later one only what changed. The message key
derives from the text, so a retry sends nothing twice. A session that lost the text to a context compaction
reads the copy that the message names. When the sessions at an address change, the next start tells the running
ones.

### Wakes

Each Claude frontend gets its [connector](../reference/messages.md#claude-connector) through the launch configuration. The
[wake service](../reference/service.md) announces an outstanding wake when it connects, which would start a turn with the root's instructions and permissions in a
session that has yet to move. So the configuration passes `--hold-in` with the root and the group directory, and
wakes wait while the session is in one of them.

Vibe has no command or hook that starts a turn in an idle session. So the kit launches it with a
[relay](../reference/messages.md#vibe-relay) before its app server, through the launcher function of the installed Vibe,
which is internal to it. When that fails, the launch runs plain Vibe, so an update of Vibe can end the wakes but not the start.

Grok has none either, and no place for a relay. So a [companion](../reference/messages.md#grok-companion) beside it opens a
second window on the same conversation with the notice as its launch argument.

**Decision:** the kit presses no key in Grok and ends the second window only with SIGKILL. A key could answer a
question that opens at that moment, and any other end cancels an open question of the user.

`session stop --all` pauses wakes, unless a busy session keeps it from ending any, and a `session start` that verifies every selected session resumes them. One
that leaves a session or the runner blocked keeps the pause and reports `wakes-not-resumed`.

## Reasons and gaps

The [summaries](https://github.com/andornaut/coordination-kit/blob/main/docs/summaries/README.md) hold older
decisions, their reasons and the known gaps by topic.
