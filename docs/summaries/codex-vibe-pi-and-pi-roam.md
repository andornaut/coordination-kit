---
title: Codex, Vibe, Pi and Pi Roam
read-when: You change what is specific to a harness other than Claude, or add a harness
updated: 2026-12-25
---

## Current state

Each harness is started, verified, instructed, named, grouped, woken and stopped as far as it allows.
Codex, Vibe and Pi run in tmux. Pi Roam runs its sessions in a background server, without tmux. The
configuration calls Vibe `mistral`. Pi and Pi Roam are two harnesses, because they share no process or
plugin API (wk-0022). Session groups are in
[session groups and checkouts](session-groups-and-checkouts.md).

## Decisions

### Codex

- A `/clear` or `/new` in Codex is recognised by the pane title, which shows the full new ID and its
  matching prefix. Coordination Kit then verifies and records the change (wk-0011). A hook on the title
  runs [`rebind`](../reference/commands.md#rebind) for it.
- `@codex_thread_short` holds the last 12 characters of the verified ID for a tmux status line. It is
  cleared when the conversation is unknown (wk-0011). A process that dies without a last title leaves the
  old value, so a tmux format should also hide it for a dead pane
  ([rebind](../reference/commands.md#rebind)).
- A `start` of Codex sessions first starts the Codex app server, unless it runs
  ([start](../reference/commands.md#start)).

### Vibe

- Vibe is identified by its native session hooks, which Coordination Kit records (wk-0012). A launch
  argument is not enough, also because it does not change after `/clear`
  ([Vibe native sessions](../design/architecture.md#vibe-native-sessions)).
- The user adds those hooks to Vibe's own `hooks.toml`
  ([setup](../guides/operations.md#configure-mistral-vibes-identity-hooks)).

### Pi

- Pi overwrites its command line, so only the proof of Coordination Kit's extension verifies it. That
  extension also delivers the wakes ([Pi sessions](../design/architecture.md#pi-sessions)).
- Workspace Kit chooses the session ID and name of Pi at the launch. As for Claude and Codex, the user
  agrees before a project is trusted (wk-0022).

### Pi Roam

- Workspace Kit creates and stops Pi Roam sessions through the server. A plugin gives each session its
  identity and delivers its wakes (wk-0022).
- Workspace Kit starts the server when `start` needs it, and never stops or restarts it, because
  `pi-roam` controls that layer ([set up Pi Roam](../guides/operations.md#set-up-pi-roam)).
- One server serves one workspace, because the plugin in it belongs to one root
  ([Pi Roam server](../reference/configuration.md#pi-roam-server)).
- The sessions of all apps with one crew share one Pi Roam project, and an app with several crews has its
  own, as in the Claude and Codex apps. A project that `start` makes for the workspace opens in the root.
  Existing sessions stay in their project (wk-0024).
- `pi-roam start` prints a sign-in link, so Workspace Kit discards its output (`startPiRoam` in
  [`src/pi-roam.ts`](../../src/pi-roam.ts)).

## Limits

- Workspace Kit needs version 0.179.0 of the Codex app server, which its exchanges were tested with
  (`requireQualified` in [`src/codex-grouping.ts`](../../src/codex-grouping.ts)). With another version,
  creating, resuming, grouping and interrupting Codex conversations fail.
- Vibe has no transport for wakes, so its sessions collect their messages themselves (wk-0012).
- Vibe was tested only offline, without model traffic (wk-0012). The live test of several sessions in a
  crew left out Vibe and the turns of Codex (wk-0020).
- After `/fork` or `/clone`, a Pi pane runs a conversation that belongs to no crew and is blocked. `stop`
  and `start` return to the session's own ([Pi sessions](../design/architecture.md#pi-sessions)).
- Pi and Pi Roam have no permission prompts, so their sessions always run in the mode `bypass`
  ([launch modes](../reference/configuration.md#launch-modes)).
