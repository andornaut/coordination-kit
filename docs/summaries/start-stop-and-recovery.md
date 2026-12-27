---
title: Start, stop and recovery
read-when: You change `session start`, `session stop`, `session restart`, directory trust or what a crash leaves behind
updated: 2026-12-26
---

## Current state

`session start` resumes the selected sessions that do not run, and with `--harness` creates one in each role that
has none of that harness. `session stop` ends sessions once they are idle and keeps their conversations.
`session restart` does both for the same sessions. One lock keeps `session start`, `session stop`, `session restart`, `session regroup` and
`session observe` from acting at the same time.
See [session start](../reference/commands.md#session-start), [session stop](../reference/commands.md#session-stop) and
[session restart](../reference/commands.md#session-restart).

## Decisions

### Start

- `session start` is the only recovery step after a reboot, a crash or a power loss, so it relies on nothing that
  an earlier process had to finish (wk-0020). See [recovery](../design/architecture.md#recovery).
- Repeating `session start` does not restart running sessions (wk-0020). A session that an interrupted `session start`
  left outside its working directory goes on from there
  ([Claude launch directory](../design/architecture.md#working-and-launch-directories)), and one without its
  instructions gets them ([recovery](../design/architecture.md#recovery)).
- After a launch, a session that is not `live` is `blocked`, also one that ended right after it, so `session start`
  exits 1 and keeps a wake pause ([session identity](../design/architecture.md#session-identity)).
- Without `--harness`, `session start` creates no session (wk-0025), and fails when the selected roles have none
  ([session start](../reference/commands.md#session-start)).
- When the server of one harness does not start, a `session start` without `--harness` blocks that harness's
  sessions and starts the others ([session start](../reference/commands.md#session-start)).
- `session start` deletes the private files of conversations that no session has (wk-0025).

### Trust

- For Claude, Codex and Pi, `session start` trusts no directory without the user's yes. At a terminal it
  asks. An agent gets the directory and the command with `--trust PATH`, to run once the user agrees
  (wk-0020). The user can agree in advance to all directories below a folder with `trustedParents`;
  Vibe and Pi Roam ask nothing (ck-0297).
- [Directory trust](../design/architecture.md#directory-trust) says what the yes covers and when a dialog stays
  for the user.

### Stop

- `session stop`, `session restart` and `session regroup` wait up to 10 minutes for each session to be idle and leave
  one that stays busy alone. Only `--now` interrupts a turn. The user decided this, and that the time is not a setting
  (ck-0289).
- `session stop` ends a session in bounded steps: it exits the frontend, and
  sends SIGTERM and then SIGKILL to one that still runs. It needs no model turn, so it works without
  quota (wk-0020). Pi gets SIGTERM without the exit keys
  ([Pi sessions](../design/architecture.md#session-identity)), and a Pi Roam session is archived
  ([Pi Roam sessions](../design/architecture.md#pi-roam)).
- [Stopping](../design/architecture.md#stopping) has the time limits, the check before each signal and the turns
  of Codex.

### Restart

- `session restart` applies a new kit version or changed settings (wk-0025). `session start` never restarts a live
  session whose settings differ, and reports it as `settings-not-applied`
  ([settings of a live session](../reference/configuration.md#settings-of-a-live-session)).
- `session restart` checks the settings and the notify addresses before it stops anything, and holds one lock
  over the stop and the start of a session, because it must come back
  ([restarting a session](../design/architecture.md#stopping)).
- A session can restart itself (wk-0025) or stop itself ([session stop](../reference/commands.md#session-stop)). A
  detached process does it, because the command would end with the turn that runs it
  ([restarting a session](../design/architecture.md#stopping)).
