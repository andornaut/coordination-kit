---
title: Codex, Vibe, Grok Build, Pi and Pi Roam
read-when: You change what is specific to a harness other than Claude, or add a harness
---

## Current state

Each harness is started, verified, instructed, named, grouped, woken and stopped as far as it allows.
Codex, Vibe, Grok Build and Pi run in tmux. Pi Roam runs its sessions in a background server, without tmux. Pi and Pi Roam are two harnesses, because they share no process or
plugin API (wk-0022). Session groups are in
[session groups and working directories](session-groups-and-working-directories.md).

## Decisions

### Model and effort

- The model and the reasoning effort of each harness are optional settings and independent of each other. The kit does not check
  whether a model supports an effort (ck-0290, ck-0298).
- New conversations get both. A resumed one keeps its model. Claude gets the effort at every launch, because it does not
  keep it with the conversation (ck-0298).

### Codex

- A `/clear` or `/new` in Codex is recognised by the pane title, which shows the full new ID and its
  matching prefix. Coordination Kit then verifies and records the change (wk-0011). A hook on the title
  runs [`session observe`](../reference/commands.md#session-observe) for it.
- `@codex-thread-short` holds the last 12 characters of the verified ID for a tmux status line. It is
  cleared when the conversation is unknown (wk-0011). A process that dies without a last title leaves the
  old value, so a tmux format should also hide it for a dead pane
  ([session observe](../reference/commands.md#session-observe)).
- A `session start` of Codex sessions first starts the Codex app server, unless it runs
  ([recovery](../design/architecture.md#recovery)).

### Vibe

- The kit starts Vibe with a conversation ID that it chose, and gives it the same ID in the environment, which Vibe
  passes on to its shell. Vibe needs no hooks (ck-0319, [identity](../reference/commands.md#identity)).
- In the shell of a Vibe that runs a model of Pi or Pi Roam, a command acts as that Pi or Pi Roam session (ck-0319).
- A relay of the kit between Vibe's window and its app server delivers the wakes, because no hook of Vibe starts a turn in
  an idle session. The kit starts it through Vibe's own launcher function, and plain Vibe when that fails (ck-0341,
  [Vibe relay](../reference/messages.md#vibe-relay)).
- The relay reads only what it needs to know which conversation is open. It logs nothing, because sign-in data passes through it (ck-0341).

### Grok Build

- A companion beside Grok delivers each wake through a second, unseen window on the same leader, with the notice as its
  launch argument. The kit presses no key in Grok, because a key could answer a question that opens at that moment (ck-0338,
  [Grok companion](../reference/messages.md#grok-companion)).
- The second window ends by SIGKILL alone, and the companion never touches the user's tmux server. Any other end cancels an
  open question and runs the user's hooks (ck-0338).
- Model and effort go into `GROK_CONFIG`, because Grok's options change the user's defaults, and a change of
  those keeps the second window off the leader (ck-0338).
- `work review` does not run on it: with a Cursor sign-in, Grok refuses structured answers. The xAI API key
  that allows them is not supported (ck-0338).

### Pi

- The kit chooses the session ID and name of Pi at the launch (wk-0022).

### Pi Roam

- The kit creates and stops Pi Roam sessions through the server. A plugin gives each session its
  identity and delivers its wakes (wk-0022).
- The kit starts the server when `session start` needs it, and never stops or restarts it, because
  `pi-roam` controls that layer ([set up Pi Roam](../guides/run-sessions.md#set-up-pi-roam)).
- One server serves several workspaces, with one page and one sign-in. The plugin finds the workspace of each
  session from the session's folder, so nothing lists the workspaces (ck-0290,
  [Pi and Pi Roam](../reference/messages.md#pi-and-pi-roam)).
- The sessions that the kit creates for a workspace share one Pi Roam project, as in the Claude and Codex apps. One that the
  kit makes opens in the root. Existing sessions, and those that the user moves, stay in the Pi Roam project that has them (ck-0300).
- `session start`, `session restart` and `session join` set the configured model and effort in the Session defaults of
  the workspace's Pi Roam project, in place of a value chosen on the page. A failure is only a warning, because the sessions
  run without them (ck-0299).
- `session join` moves a session whose folder is outside the workspace to its project's folder (ck-0293), unless that folder
  is in another workspace that has the session, because a session belongs to one workspace (ck-0294).
- `pi-roam start` prints a sign-in link, so the kit discards its output (`startPiRoam` in
  [`src/launch/pi/roam.ts`](../../src/launch/pi/roam.ts)).

## Limits

- The kit needs a release of the Codex app server from 0.179.0 on, the first that its exchanges were tested with
  (`requireQualified` in [`src/launch/codex/grouping.ts`](../../src/launch/codex/grouping.ts)). With an earlier one,
  creating, resuming, grouping and interrupting Codex conversations fail.
- The launcher function and the protocol of Vibe's app server are internal to Vibe, so an update of Vibe can end its wakes.
  `status` then reports `session-not-connected` (ck-0341).
- The leader and `active_sessions.json` of Grok can change with a release. Without the expected rows nothing is sent, and
  `status` reports `session-not-connected` (ck-0338).
- The wakes of Grok are untested with a real model, and Grok is untested on macOS (ck-0338).
- Vibe was tested with a real model only in the mode `bypass`. An installation by pipx and macOS are untested (ck-0341). The live test of several sessions in a
  role left out Vibe and the turns of Codex (wk-0020).
- Pi and Pi Roam have no permission prompts, so their sessions always run in the mode `bypass`
  ([permission mode](../reference/configuration.md#permission-mode)).
