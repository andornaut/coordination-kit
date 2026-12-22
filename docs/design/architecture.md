# Architecture

Workspace Kit runs each registered role of a Coordination Kit workspace as an
agent session in tmux, sends it its startup instructions and, when the
workspace manages it, starts and stops the Delivery Kit runner. It is a CLI
only: the package exports no modules.

## Ownership

| Owner            | Owns                                                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coordination Kit | Identity, the [registry](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/registry.md), messages, questions, holds, wake delivery and [work records](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md#work-records). |
| Delivery Kit     | The [resident runner](https://github.com/andornaut/delivery-kit/blob/main/docs/reference/runner.md) and the delivery of each app.                                                                                                                                         |
| Workspace Kit    | Processes: tmux, launching and stopping frontends, startup instructions, Delivery Kit runner startup and the [managed skills](#managed-skills).                                                                                                                           |

A question that needs a conversation ID is Coordination Kit's, and one that
needs a process or pane is Workspace Kit's.

Each app is declared under `apps` in `coordination-kit.json`; a standalone
project is one app at `.`. Workspace Kit takes the roles, their harnesses,
conversations, working directories and instructions files from Coordination
Kit's [`role list`](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#role-list),
and commands select them by [address](../reference/commands.md#addresses).

## Sessions

Each role runs one frontend for its registered harness (Claude, Codex or
Vibe, selected as `mistral`) in a tmux window.

### Session names

A role of an app with named roles is named `<short>-<role>`, such as
`ada-tech`, using the `short` from `coordination-kit.json` that `role list`
reports. A single-role app, such as a kit or the workspace role, uses its
app ID, such as `workspace-kit`.

```json
{
  "schema": 2,
  "instructionsRoot": "docs/roles",
  "apps": {
    "ada-the-navigator": {
      "path": "../ada-the-navigator",
      "short": "ada",
      "roles": ["art", "gameplay", "tech"],
      "defaultRole": "tech"
    }
  }
}
```

The session name names the role's tmux window in `claude-SUFFIX`,
`codex-SUFFIX` or `mistral-SUFFIX`, with the suffix from
[`tmuxSessionSuffix`](../reference/configuration.md#tmuxsessionsuffix). The window name
is also the Codex thread name and the Claude launch and Remote Control title, so a handoff keeps it.

With the suffix `games`, the role `ada-the-navigator/tech` runs in the
window `ada-tech` of `claude-games` with the title `ada-tech`.
The single-role app `workspace-kit` runs in the window `workspace-kit` with the title
`workspace-kit`. Workspace Kit keeps verified live sessions in their panes.

Vibe keeps the managed tmux window name. To give a Vibe conversation a searchable display title,
use its native [`/rename`](https://docs.mistral.ai/vibe/code/cli/commands-shortcuts) command in that
conversation with the same title as a Claude session.

### Cleared Claude sessions

After `/clear`, a Claude frontend keeps its launch ID in its command line and
its pane markers name that ID, while `role join` binds the role to the new
conversation and `role list` reports the old ID in the role's `clearedFrom`.
A Claude frontend, pane marker or exited shell's marker whose ID is the
registered conversation or in `clearedFrom` belongs to the role's session: a
live session is kept and its markers are rewritten to the registered ID, and a
relaunch resumes the registered ID. Any other ID still blocks the role. Codex
sessions recognize a previous resume ID only when it is in Coordination Kit's
`codexResetFrom` lineage and the exact managed pane corroborates the current
registered thread with its title and markers.

`check` reports two selected roles whose names collide in one tmux session.
`start` places a new window at its alphabetical place; see
[start](../reference/commands.md#start).

### Codex thread names

`start` gives the thread of each selected Codex role that it launches or keeps
live the role's session title. It runs `codex app-server proxy --sock SOCKET`
with the control socket that `role list` reports, upgrades the connection to a
WebSocket, sends `initialize` and the `initialized` notification, reads the
thread with `thread/read` and sends `thread/name/set` only when the thread has
another name. Workspace Kit cannot create a Codex thread.

Codex launches request `tui.terminal_title=["thread-title","thread-id"]`.
An unnamed `/clear` or `/new` target emits its full UUID and the independent
29-character ID prefix. A named thread emits its name and prefix. The
[rebind command](../reference/commands.md#rebind) uses the complete unnamed
UUID for a reset and lets Coordination Kit verify native ownership. The pane
option `@codex_thread_short` exposes only the verified final 12 digits.

### Vibe native sessions

Vibe starts with `--session-id` or resumes with `--resume`, and requests the
registered checkout through `--workdir`. A saved session can retain its
original native checkout even when the frontend's process directory differs.
Workspace Kit therefore requires Coordination Kit's active native hook proof
of the current ID, PID, process start time and checkout, as well as the exact
managed tmux pane and frontend checkout. A launch argument alone is insufficient,
including after `/clear`. The native end hook invalidates old proof before a
replacement is accepted. See [Vibe hook setup](../guides/operations.md).

### Working directories

Every role session, in a single-role or multi-role app, works in its app's
directory in the app's primary checkout: the app's `path`, which `role list`
reports as each role's `cwd`. Roles of one app share that directory. Changes
happen in worker worktrees, which the roles create for their workers;
Workspace Kit creates no worktree or branch.

`start` reports a role whose working directory is missing as blocked without
launching it. `check`, `status` and `instructions` report it as a problem.

### Claude launch directory

Claude groups a session in its app by the Git repository of the session's
directory at the time it registers Remote Control, and the session keeps that
group when it moves. Coordination Kit owns the launch directory: the workspace
root for an app with one role and the role's checkout for an app with several,
which `role list` reports as `claudeLaunchCwd`.

When the launch directory is the checkout, the session starts there. Otherwise
Workspace Kit launches Claude in the root without a prompt and moves the session
with `/cd CHECKOUT` once it has registered. The session's process, transcript, instructions, skills, settings, tool
hooks and MCP servers are then the checkout's, and the root's permission rules
and tool hooks stop applying.

`/cd` does not load two things, which Workspace Kit passes with `--settings`
in `.workspace-kit/session-frontends/<conversation>.settings.json`, a private
file that each launch rewrites:

- `autoMemoryDirectory`: the value in the checkout's
  `.claude/settings.local.json`, else in its `.claude/settings.json`, else the
  checkout repository's default auto memory directory. A checkout value must be
  absolute or start with `~/`. The default is omitted when the user's settings
  set a directory, or when `CLAUDE_CONFIG_DIR` and
  `CLAUDE_CODE_PROJECT_DIR_NAME` are both set, since those apply in every
  directory.
- The `SessionStart` command hooks of the checkout's `.claude/settings.json`
  and `.claude/settings.local.json`, for the sources `startup` and `resume`
  that their matchers select. Each runs in the checkout with
  `CLAUDE_PROJECT_DIR` set to it. Claude runs the checkout's own hooks for
  later sources such as `compact`. None are passed when the checkout's
  settings set `disableAllHooks`.

Workspace Kit reads only these keys and reports an invalid file by its path,
without its contents.

After `start` confirms the development-channels warning, it takes these steps
for each session independently:

1. With Remote Control on, [verify the session's group](#session-groups) and
   correct it.
2. Type `/cd CHECKOUT` in the pane once, and submit it only when the prompt
   holds exactly that command. Workspace Kit types only while the pane runs the
   verified session in the expected directory, outside copy mode, with no dialog
   and an empty prompt; a dim suggestion counts as empty. It waits up to 30
   seconds for that, and never clears a draft.
3. Wait up to 60 seconds for the frontend's process directory to be the
   checkout, and only then send the startup instructions through the inbox, as
   `instructions --send` does.

A session that launches in its checkout skips step 2. With Remote Control on,
its instructions also follow step 1, because they start a turn.

Until it arrives, the session is `blocked` with the problem `checkout-not-reached`: it
is preserved, receives no instructions and is not relaunched or stopped; see
[Recover a session that did not reach its checkout](../guides/operations.md#recover-a-session-that-did-not-reach-its-checkout).

A held handoff target gets its handoff prompt instead of an inbox orientation,
because the role's inbox belongs to the source until the handoff completes.
When it launches in the root, its settings file adds a background
`SessionStart` hook (`asyncRewake`) that waits up to 600 seconds for the
session's process to reach the checkout and then starts a turn with the prompt.
The prompt is in the private file `<conversation>.prompt.txt` beside the
settings file. The hook removes that file before it delivers the prompt, and
each launch of the conversation removes or replaces it, so a prompt is
delivered at most once and only for its launch.

When `disableAllHooks` is `true` in the user's, the root's or the checkout's
Claude settings, a held target launches in its checkout with the handoff prompt
as its launch prompt, and the report gives the reason as `launchReason`.
Workspace Kit does not detect hook restrictions in managed Claude settings,
such as `allowManagedHooksOnly`, which stop the delivery.

A session that runs in its checkout is live whichever
directory it launched in, so the launch directory takes effect at the next
launch.

### Session groups

Each harness decides how its native app groups a session, and Workspace Kit
handles them behind one interface, `src/session-grouping.ts`, which reads a
session's group and corrects it. `start`, `status` and
[`regroup`](../reference/commands.md#regroup) use only that interface.

| Harness | Group                                                                         | Correction                                                                                                        |
| ------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Claude  | The Git repository of the directory in which it registered Remote Control     | Disconnect and reconnect Remote Control in the launch directory, through the session's pane                       |
| Codex   | The conversation's native directory, which `role list` gives as its app needs | Set the directory through the control socket while no turn runs (state `idle` or `systemError`), and read it back |
| Vibe    | None, reported as `unsupported`                                               | None                                                                                                              |

Claude shows a registration only in its pane, as the session URL in
`/remote-control is active`. A resumed conversation reattaches to its earlier
registration, wherever that was created. Workspace Kit therefore records each
registration that it sees created, in the private file
`.workspace-kit/session-frontends/<conversation>.registration.json`: the
session part of the URL, the directory, the time and the frontend's process
ID. It sees one created when `start --new` creates the conversation and when it
reconnects a session itself.

A Claude group is `verified` when the live process has a record for the role's
launch directory and the pane shows no other registration and no later
disconnection. Otherwise it is `unverified`.

`start` waits up to 30 seconds for the registration. When it has no record, it
disconnects Remote Control and connects it again in the launch directory. A
session whose group it cannot verify still moves, works and gets its
instructions, and `start` reports `group-unverified` and exits 1. When a turn
that a wake started was the cause, `start` also schedules a
[`regroup --when-idle`](../reference/commands.md#regroup) for the session.

`regroup` does the same in a live session, in its pane:

1. `/remote-control`, then "Disconnect this session" in the menu.
2. `/rename TITLE` with the session's [title](#session-names).
3. `/cd ROOT/.workspace-kit/group`, when the session launches in the root.
4. `/remote-control`, and wait for a registration that the pane has not shown.
5. `/cd CHECKOUT`.

Each step waits a bounded time for the exact screen state or process directory
and is never repeated. A failed step stops the sequence. When the session is
then outside its checkout, Workspace Kit tries once to return it there.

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
at each `/cd`, from version 2.1.246. A checkout inside the root keeps its own
instructions.

`regroup` skips the session when the directory is not owned, is or holds a
symbolic link, holds any other entry or belongs to another repository. The root's
path has the same limits as a checkout's, which leave no glob characters.

A session that an interrupted `start` or `regroup` left in the root or in that
directory is `blocked` as `checkout-not-reached`. `regroup` continues from there:
it reconnects Remote Control when the group is not verified, moves the session to
its checkout and sends its startup instructions, whose message key keeps them
from being sent twice.

`start --handoff ID` continues for a held Claude target in the same way. It
accepts only the role's registered conversation, or before the target joins, the
one frontend in the role's window whose pane markers name the role, its
conversation and the handoff. The launch hook then delivers the handoff prompt.
It removes the prompt's file first, so a file that remains 10 seconds after the
move is reported as not delivered.

## Startup instructions

`start` writes the startup instructions for each role it launches and sends
them to the new session after verifying the exact live binding.
`instructions` writes them, and `instructions --send` sends them to a verified
live session; see [instructions](../reference/commands.md#instructions). Both
send only to a frontend that matches its
[remote configuration](../reference/configuration.md#remote-configuration) and
[launch mode](../reference/configuration.md#launch-mode-match).

Workspace Kit writes the startup instructions to
`.workspace-kit/session-instructions/<conversation>-<hash>.md`. They carry
only live facts:

- the role, its harness, its conversation and the registry revision;
- the exact Coordination Kit command, `node 'CLI' --root 'ROOT'`;
- where the role rebuilds its state: `git worktree list`, `work list` and
  `status ROLE`;
- its working directory;
- for a held handoff target, the instruction to preserve the hold, and for a
  fresh target with no registered conversation, the `role join` to run first.

For Vibe, the orientation is stored in the durable inbox and the session must
collect it manually.

The startup instructions list no other roles; a session reads them from
`coordination-kit role list`.

After these facts come the app instructions verbatim under the heading
`## App instructions: PATH`, then the role instructions verbatim under
`## Role instructions: PATH`, with `PATH` relative to the workspace root when
it lies below it. Each section appears only when `role list` reports its file,
in the field `instructions` of the app or role entry. Coordination Kit resolves
both from the app's instructions root, `instructionsRoot`, by default
`docs/roles`: `<app id>.md` for the optional app instructions and `<role>.md`
for each declared role; see its
[instructions](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/configuration.md#instructions).

- A missing file is reported as `null`, and the startup instructions omit that
  section.
- `check` fails with Coordination Kit's `instructions-missing` problem for a
  declared role without its role instructions, and with
  `instructions-name-conflict` when a role's file is also an app's
  instructions. An app without declared roles needs none.
- A reported file that cannot be read fails the startup instructions.

The text of the startup instructions identifies them: a changed fact produces
new startup instructions and a new orientation message.

## Wakes

Each Claude frontend receives wakes through an MCP server named
`coordination-kit`, which runs Coordination Kit's
[`wake serve`](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#wake-serve).
The channel takes its role from the Claude session that starts it. Workspace
Kit writes the launch configuration under `.workspace-kit/`. The channel
survives the move to the [checkout](#claude-launch-directory).

`wake serve` announces an outstanding wake when it starts. For a session that
launches in the root, the configuration therefore runs it behind a filter,
`workspace-kit wake-filter`, an internal command. The filter holds channel
notifications while the session's process directory is the root or
[`.workspace-kit/group`](#session-groups), and releases them in order once it is
anywhere else, so no wake starts a turn with the root's instructions and
permissions. Every other line passes at once. The filter ends with the server,
its input or the session. A session that stays in the root, or that its user
moves there, gets its wakes when it leaves. A session that launches in its
checkout runs `wake serve` directly.

Claude keeps the configuration that it started with. A session launched by
Workspace Kit 2.8 or earlier has no filter until its next restart, so a wake
during a `regroup` can start a turn in `.workspace-kit/group`, where the root's
instructions are excluded.

`stop --all` pauses automatic wakes with
`coordination-kit wake pause`, which wake publishers and Claude channels of
the same workspace observe. A verified `start --all` resumes them. Selected-role
starts, `--handoff` starts and failed starts keep the pause.

### Stale wake channels

A wake channel server started by Coordination Kit 24.7.0 or later replaces
itself after an install, and the Claude session keeps its connection. An
earlier server stays on the code it started with. Coordination Kit refuses the
wakes of a server that has not been replaced and, once it has refused one, lists
the role under `staleChannels` in its `status`. Workspace Kit's `status` reports each such
role as a problem and restarts nothing; the
[package set change](../guides/operations.md#change-the-package-set) restarts
or reconnects the frontend.

## Runner lifecycle

A workspace has one Delivery Kit runner, which schedules every delivery app.
Delivery Kit decides which apps deliver: the `role list` apps whose checkout
has a `delivery-kit.json`. With [`delivery.managed`](../reference/configuration.md#delivery)
`true`, Workspace Kit starts and stops the runner; otherwise it is managed
elsewhere.

Workspace Kit requires Delivery Kit, and Delivery Kit requires Coordination
Kit. Install the exact Delivery Kit archive at the workspace root, beside
Coordination Kit. App checkouts do not need it. Workspace Kit runs that install
with `--root ROOT` and removes `DELIVERY_KIT_ROOT`, `COORDINATION_KIT_ROOT`,
`SSH_AUTH_SOCK` and the caller's native session IDs from its environment, so
the runner's pushes use the repository's SSH configuration, such as a key or an
`IdentityAgent` in the SSH config. A missing install fails each call, and
`check` reports it as a problem.

| Command                                            | Delivery Kit call                                               |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `check` unless `delivery.managed` is `false`       | `check --root ROOT`                                             |
| `status`                                           | `status --root ROOT`                                            |
| `start --all`                                      | `status --root ROOT`, then `runner start --root ROOT` if needed |
| `stop --all`                                       | `runner stop --root ROOT`                                       |
| `start ADDRESS`, `start --handoff`, `stop ADDRESS` | None                                                            |

`ROOT` is the workspace root. `start` and `stop` manage the runner only when
`delivery.managed` is `true`.

- `start` adds one `--notify ADDRESS` for each `delivery.notify` entry. The
  runner always messages each app's default role; without entries it has no
  other recipients. `status` reports the running runner's addresses.
- `start` keeps a verified running runner. When Delivery Kit refuses
  `runner start` with `runner-active` because a runner already holds the
  root's locks, or with another refusal code, `start` reports `blocked` with
  that reason. Delivery Kit starts nothing while its root check reports a
  problem, and `start` reports `blocked` with the problems Delivery Kit prints.
- `stop` keeps the default 15-minute wait of `runner stop` for every app to be
  idle and waits up to 1080 seconds for the command. A stop that Delivery Kit
  blocks, such as for an invalid deployment receipt, is reported as `blocked`
  with each problem it reports.

The runner reports are described under [status](../reference/commands.md#status),
[start](../reference/commands.md#start) and [stop](../reference/commands.md#stop).

## Managed skills

Workspace Kit ships agent skills in its package under `skills/`, and every
`start` installs them in the workspace root before launching sessions:

| Skill               | Covers                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace-handoff` | Moving roles between harnesses in the phases prepare, send, complete and cancel, with Coordination Kit, Delivery Kit and Workspace Kit commands together. |

Recovering a role on its current harness is not part of it; see
[Recover a role](../guides/operations.md#recover-a-role) and Coordination
Kit's `coordination-session` skill.

The sync copies each managed skill into `.agents/skills/NAME/` at the
workspace root, creating `.agents/skills` when it is missing. Coordination
Kit's `role join` at the root creates the `.claude/skills` link to that
folder, through which Claude Code reads it, and checks the layout, so
Workspace Kit only copies its skill folders. The managed skills are
kit-owned: each sync overwrites them from the installed package. Edit a
managed skill only in the Workspace Kit repository.
See [start](../reference/commands.md#managed-skills) for the report.

## Coordination Kit interface

Workspace Kit runs the workspace's installed Coordination Kit CLI with
`--root` set to the workspace and without the caller's native session IDs, so
Coordination Kit treats it as the reserved `operator` identity. Workspace Kit
imports no Coordination Kit modules and reads none of its files.

| Command                         | Workspace Kit uses                                                                                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role list`                     | Revision, workspace root, state directory, Codex control socket, each app's short name and app instructions, and each role's app, short name, role, harness, conversations, `clearedFrom`, `cwd`, `claudeLaunchCwd` and role instructions |
| `check`                         | Part of `check`: each app's work files and documentation, whose problems and warnings `check` lists                                                                                                                                       |
| `role check [ADDRESS...]`       | The identity part of `status`, whose problems `status` lists, and the guard before each launch by `start` and each `instructions --send`: the role is bound, its conversation exists on its harness and the Codex socket answers          |
| `question list --state pending` | Roles whose frontends `stop` must leave open                                                                                                                                                                                              |
| `wake pause`, `wake resume`     | Around `stop --all` and `start --all`                                                                                                                                                                                                     |
| `status --format json`          | The wake pause in `status` and `start --all`, and each selected role's pending questions, active holds, unread messages and stale wake channel in `status`                                                                                |
| `handoff show ID`               | For `--handoff ID`, the handoff's state, target harness and roles                                                                                                                                                                         |
| `msg send --key KEY`            | Startup instructions for launched sessions and `instructions --send`, keyed so a retry returns the stored original                                                                                                                        |
| `wake serve`                    | The MCP channel server in each Claude frontend's launch configuration, behind the [filter](#wakes) when it launches in the root                                                                                                           |

`start`, `stop`, `status` and `instructions` read `role list` again before each
change and refuse when its revision has changed.

## State and configuration

Each kit keeps its configuration in `<root>/<kit>.json` and its state in
`<root>/.<kit>/`, where the root is the workspace root from `role list`.

| Kit           | State                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------- |
| Workspace Kit | Locks, startup instructions and frontend configurations in `.workspace-kit/`.             |
| Delivery Kit  | Runner locks and each app's bus in `.delivery-kit/`. Workspace Kit passes nothing for it. |

Ignore the state folders in Git. Configuration stays tracked:
`delivery-kit.json` in each app's repository, and `coordination-kit.json` and
`workspace-kit.json` in the workspace repository.

## Compatibility

Package peers are Coordination Kit `>=24.6.0 <25.0.0` and Delivery Kit
`>=24.0.0 <25.0.0`. Workspace Kit finds each kit's CLI through the `bin` entry
of the package installed at the workspace root. It runs Coordination Kit only
inside the peer range, so commands and startup instructions fail with a
missing or out-of-range install. `check` reports a kit that is missing at the workspace
root, outside its peer range or unreadable; see
[check](../reference/commands.md#check). Commands that run an unreadable kit,
`status` included, fail or report it with that reason. Qualify the exact
package set before changing it; see
[Change the package set](../guides/operations.md#change-the-package-set).

## Topics

- [Work tracking](work-tracking.md) records where the kit's approved work and
  its progress live.
