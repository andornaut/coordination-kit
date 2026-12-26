---
title: Start, stop and recovery
read-when: You change `start`, `stop`, `restart`, directory trust or what a crash leaves behind
updated: 2026-12-25
---

## Current state

`start` resumes the selected sessions that do not run, and with `--harness` creates one in each crew that
has none of that harness. `stop` ends sessions within a bounded time and keeps their conversations.
`restart` does both for the same sessions. One lock keeps `start`, `stop`, `restart`, `regroup` and
`rebind` from acting at the same time.
See [start](../reference/commands.md#start), [stop](../reference/commands.md#stop) and
[restart](../reference/commands.md#restart).

## Decisions

### Start

- `start` is the only recovery step after a reboot, a crash or a power loss, so it relies on nothing that
  an earlier process had to finish (wk-0020). See [recovery](../design/architecture.md#recovery).
- Repeating `start` does not restart running sessions (wk-0020). A session that an interrupted `start`
  left outside its working directory goes on from there
  ([Claude launch directory](../design/architecture.md#claude-launch-directory)), and one without its
  instructions gets them ([recovery](../design/architecture.md#recovery)).
- After a launch, a session that is not `live` is `blocked`, also one that ended right after it, so `start`
  exits 1 and keeps a wake pause ([session identity](../design/architecture.md#session-identity)).
- Without `--harness`, `start` creates no session (wk-0025), and fails when the selected crews have none
  ([start](../reference/commands.md#start)).
- When the server of one harness does not start, a `start` without `--harness` blocks that harness's
  sessions and starts the others ([start](../reference/commands.md#start)).
- `start` deletes the private files of conversations that no session has (wk-0025).

### Trust

- `start` trusts no directory without the user's yes. At a terminal it asks. An agent gets the directory
  and the command with `--trust PATH`, to run once the user agrees (wk-0020).
- Workspace Kit cannot verify that an agent asked. It accepts that because the user often answers in the
  agent's conversation ([directory trust](../design/architecture.md#directory-trust)).
- Claude's trust dialog is answered only when it matches word for word. One that also lists hooks or
  permissions stays for the user ([directory trust](../design/architecture.md#directory-trust)).

### Stop

- `stop` ends a session in bounded steps: it waits for the turn, interrupts it and exits the frontend, and
  sends SIGTERM and then SIGKILL to one that still runs. It needs no model turn, so it works without
  quota (wk-0020). Pi gets SIGTERM without the exit keys
  ([Pi sessions](../design/architecture.md#pi-sessions)), and a Pi Roam session is archived
  ([Pi Roam sessions](../design/architecture.md#pi-roam-sessions)).
- The user decided to keep the setting `stopTimeoutSeconds` (wk-0038).
- Before each signal the process is read again and must still have the same PID and start time
  ([stopping a session](../design/architecture.md#stopping-a-session)).
- Codex runs its turns in the app server, where they outlive the frontend, so `stop` also interrupts the
  turn there ([stopping a session](../design/architecture.md#stopping-a-session)).

### Restart

- `restart` applies a new kit version or changed settings (wk-0025). `start` never restarts a live
  session whose settings differ, and reports it as `settings-not-applied`
  ([settings of a live session](../reference/configuration.md#settings-of-a-live-session)).
- `restart` checks the settings and the notify addresses before it stops anything, and holds one lock
  over its stop and its start, because its sessions must come back
  ([restarting a session](../design/architecture.md#restarting-a-session)).
- A session can restart itself (wk-0025) or stop itself ([stop](../reference/commands.md#stop)). A
  detached process does it, because the command would end with the turn that runs it
  ([restarting a session](../design/architecture.md#restarting-a-session)).

## Limits

- Others can have to wait up to 90 seconds for the items of a stopped Codex session, because the app
  server unloads the conversation later
  ([stopping a session](../design/architecture.md#stopping-a-session)).
