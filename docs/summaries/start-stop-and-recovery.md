---
title: Start, stop and recovery
read-when: You change `session start`, `session stop`, `session restart`, directory trust or what a crash leaves behind
updated: 2026-12-26
---

## Current state

`session start` resumes the selected sessions that do not run, and with `--harness` creates one in each role that
has none of that harness. `session stop` ends sessions within a bounded time and keeps their conversations.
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

- `session start` trusts no directory without the user's yes. At a terminal it asks. An agent gets the directory
  and the command with `--trust PATH`, to run once the user agrees (wk-0020).
- The kit cannot verify that an agent asked. It accepts that because the user often answers in the
  agent's conversation ([directory trust](../design/architecture.md#directory-trust)).
- Claude's trust dialog is answered only when it matches word for word. One that also lists hooks or
  permissions stays for the user ([directory trust](../design/architecture.md#directory-trust)).

### Stop

- `session stop` ends a session in bounded steps: it waits for the turn, interrupts it and exits the frontend, and
  sends SIGTERM and then SIGKILL to one that still runs. It needs no model turn, so it works without
  quota (wk-0020). Pi gets SIGTERM without the exit keys
  ([Pi sessions](../design/architecture.md#session-identity)), and a Pi Roam session is archived
  ([Pi Roam sessions](../design/architecture.md#pi-roam)).
- The user decided to keep the setting `stopTimeoutSeconds` (wk-0038).
- Before each signal the process is read again and must still have the same PID and start time
  ([stopping a session](../design/architecture.md#stopping)).
- Codex runs its turns in the app server, where they outlive the frontend, so `session stop` also interrupts the
  turn there ([stopping a session](../design/architecture.md#stopping)).

### Restart

- `session restart` applies a new kit version or changed settings (wk-0025). `session start` never restarts a live
  session whose settings differ, and reports it as `settings-not-applied`
  ([settings of a live session](../reference/configuration.md#settings-of-a-live-session)).
- `session restart` checks the settings and the notify addresses before it stops anything, and holds one lock
  over its stop and its start, because its sessions must come back
  ([restarting a session](../design/architecture.md#stopping)).
- A session can restart itself (wk-0025) or stop itself ([session stop](../reference/commands.md#session-stop)). A
  detached process does it, because the command would end with the turn that runs it
  ([restarting a session](../design/architecture.md#stopping)).

## Limits

- Others can have to wait up to 90 seconds for the items of a stopped Codex session, because the app
  server unloads the conversation later
  ([stopping a session](../design/architecture.md#stopping)).
