---
title: Session groups and working directories
read-when: You change where Claude launches, the move to the working directory, `regroup` or a session's group in its app
updated: 2026-12-25
---

## Current state

The Claude and Codex apps group sessions by directory. The sessions of an app with one crew belong under
the workspace, and those of an app with several under the app. For an app with several crews, Workspace
Kit launches Claude in the working directory. For an app with one crew it launches Claude in the root,
waits for Remote Control to register, and then moves the session to its working directory with `/cd`. A
Codex conversation has its own directory for the group, and its frontend runs in the working directory.
`status` reports each group, and `regroup` corrects the group of a live session. See
[session groups](../design/architecture.md#session-groups).

## Decisions

### Claude

- Coordination Kit owns the launch directory and reports it as `claudeLaunchCwd` (wk-0014).
- The move waits for the registration for a bounded time, because Claude takes the group from the
  directory in which it registers. A launch prompt with `/cd` can move a long conversation first. Without
  a registration in time, the session moves and `start` reports that its group is not verified (wk-0017).
- With Remote Control off, no registration is awaited (wk-0017), and the session has no group
  ([status](../reference/commands.md#status)).
- `/cd` does not load the working directory's auto memory directory and its `SessionStart` hooks for startup
  and resume, so a launch in the root passes them with `--settings` (wk-0014). The
  [launch directory](../design/architecture.md#claude-launch-directory) section has the exceptions.
- A session gets its startup instructions only once its process directory is the working directory. One
  that did not get there is reported (wk-0014).
- Wakes of a session that launched in the root are held until it has left, because a turn there would run
  with the root's instructions and permissions ([wakes](../design/architecture.md#wakes)).
- `start` and `regroup` type the command of each step once, only in a verified session at an empty prompt
  (wk-0017, [session groups](../design/architecture.md#session-groups)). They do not clear a draft
  ([launch directory](../design/architecture.md#claude-launch-directory)).

### Verified groups

- Claude shows a registration only in its pane, and a resumed conversation returns to its earlier one. So
  a Claude group is verified only by a record of a registration that Workspace Kit saw created for the
  launch directory (wk-0018).
- A group that `start` cannot verify is a problem and makes it exit 1, but the session keeps running
  (wk-0018).
- Each harness implements one grouping interface, `src/session-grouping.ts`. One without a group reports
  `unsupported` (wk-0018).

### Regroup

- `regroup` corrects live sessions without a restart (wk-0018). It moves a Claude session that launches
  in the root through `.workspace-kit/group` and not through the root, because the root's instruction
  files would stay in the conversation ([session groups](../design/architecture.md#session-groups)).
- It skips and reports a session whose group it cannot correct now, such as one that is busy, holds a
  draft or has a pending question, and goes on with the others (wk-0018).
- A session that runs `regroup` for itself is regrouped by a detached process once it is idle (wk-0018).
- Codex grouping accepts a recorded directory that is the workspace root or the working directory, or
  that no longer exists, as after a rename of the root. It refuses any other existing directory (wk-0019).

## Limits

- Claude Remote Control refuses a root whose `origin` URL has a path segment `.git`. The user has to set
  another URL ([steps that need you](../guides/operations.md#steps-that-need-you)).
- A session that was registered under another name keeps its old title in the Claude app until the user
  or a `regroup` that reconnects it renames it
  ([steps that need you](../guides/operations.md#steps-that-need-you),
  [session groups](../design/architecture.md#session-groups)).
- `regroup` cannot remove instruction files that a session loaded while it worked in the root
  ([steps that need you](../guides/operations.md#steps-that-need-you)).
