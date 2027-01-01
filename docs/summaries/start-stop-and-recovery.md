---
title: Start, stop and recovery
read-when: You change `session start`, `session stop`, `session restart`, directory trust or what a crash leaves behind
---

## Current state

`session start` resumes the selected sessions that do not run, and with `--harness` creates one in each role that
has none of that harness. `session stop` ends sessions once they are idle and keeps their conversations.
`session restart` does both for the same sessions. One lock keeps `session start`, `session stop`, `session restart`, `session regroup`,
`session observe` and an upgrade by `init` from acting at the same time.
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
  exits 1 and keeps a wake pause ([problems of sessions](../reference/commands.md#problems-of-sessions)).
- Without `--harness`, `session start` creates no session (wk-0025), and fails when the selected roles have none
  ([session start](../reference/commands.md#session-start)).
- When the server of one harness does not start, a `session start` without `--harness` blocks that harness's
  sessions and starts the others (`serveHarnesses` in [`src/launch/sessions/start.ts`](../../src/launch/sessions/start.ts)).
- `session start` deletes the private files of conversations that no session has (wk-0025).

### Trust

- For Claude, Codex and Pi, `session start` trusts no directory without the user's yes. At a terminal it
  asks. An agent gets the directory and the command with `--trust PATH`, to run once the user agrees (wk-0020).
  The kit cannot verify that the agent asked. The user can agree in advance to all directories below a folder with `trustedParents`;
  Pi Roam asks nothing (ck-0297). Vibe asks in its window, which the kit reports and does not answer (ck-0341), and so does Grok (ck-0338).
- [Directory trust](../design/architecture.md#directory-trust) says what the yes covers and when a dialog stays
  for the user.

### Stop

- `session stop`, `session restart` and `session regroup` wait up to 10 minutes for each session to be idle and leave
  one that stays busy alone. Only `--now` interrupts a turn. The user decided this, and that the time is not a setting
  (ck-0289). Questions and approvals of Vibe and Grok are recognised (ck-0341, ck-0338). Dialogs of Pi are not, so a turn that waits at one can be ended
  (`paneReason` in [`src/launch/sessions/idle.ts`](../../src/launch/sessions/idle.ts)).
- `session stop` ends a session in bounded steps: it exits the frontend, and
  sends SIGTERM and then SIGKILL to one that still runs. It needs no model turn, so it works without
  quota (wk-0020). Pi and Grok get SIGTERM without the exit keys
  ([stopping](../design/architecture.md#stopping)), and a Pi Roam session is archived
  ([Pi Roam sessions](../design/architecture.md#pi-roam)).
- [Stopping](../design/architecture.md#stopping) has the time limits, the check before each signal and the turns
  of Codex.

### Restart

- `session restart` applies a new kit version, permission mode, Remote Control setting or Claude effort (wk-0025, ck-0298).
  A changed model, and a changed effort of another harness, reach only new conversations (ck-0290, ck-0298).
- `session start` never restarts a live session whose settings differ, and reports it as blocked. `status` and
  `session instruct` report `settings-not-applied`
  ([settings of a live session](../reference/configuration.md#settings-of-a-live-session)). A different model or effort is not
  reported, since the user can pick one in the session (ck-0298), nor is Remote Control that was turned off
  (`unappliedSetting` in [`src/launch/sessions/plan.ts`](../../src/launch/sessions/plan.ts)).
- `session restart` checks the settings and the notify addresses before it stops anything, and holds one lock
  over the stop and the start of a session, because it must come back
  ([restarting a session](../design/architecture.md#stopping)).
- A session can restart itself (wk-0025) or stop itself ([session stop](../reference/commands.md#session-stop)). A
  detached process does it, because the command would end with the turn that runs it
  ([restarting a session](../design/architecture.md#stopping)).
