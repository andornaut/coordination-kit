---
title: Startup instructions
read-when: You change what a session is told at its start, after `/clear`, or when its role or the kits change
---

## Current state

Each session gets its startup instructions: its facts, the kits' commands, and the project and role
instructions verbatim. The kit sends them as a Coordination Kit message. For a session that the user opened,
[`session join`](../reference/commands.md#session-join) prints the kit's command, the paths of its instructions files and the
general work rules instead. The first message of a
conversation has the whole text, and later ones only the changes. `session start` and `session restart` send
it, and so do `session regroup` for a session that it brings to its working directory and `session observe`
after a Codex reset. `session instruct` sends it on request, and `/clear` in Claude shows the text again. See
[startup instructions](../design/architecture.md#startup-instructions).

## Decisions

- The text has facts and commands, and no general rules. Coordination Kit owns those (wk-0028), and the text
  names its command that prints them, `instructions show work` (wk-0042, ck-0289).
- The first line says why the message was sent, that it needs no reply and where the latest copy is
  (wk-0028), for a session that lost the text to a context compaction
  ([startup instructions](../design/architecture.md#startup-instructions)).
- When the text changed, the message after `session restart` says that the kit restarted the session. An unchanged text
  is not sent again (`sendStartupMessage` in
  [`src/launch/instructions/startupMessage.ts`](../../src/launch/instructions/startupMessage.ts)). The text names the
  permission mode, so that a changed one shows (wk-0034).
- The text does not name the kit versions, because no session has to act on them (wk-0038).
- The text lists the role's other sessions with their harness and the lead. `session start` tells the running
  sessions of the selected roles when that list changed since their last message (wk-0035).
- Paths of instructions files are absolute (wk-0028).
- The file of a conversation's instructions keeps its name when its text changes, because the `/clear` hook
  of a running Claude session reads it
  ([cleared sessions](../design/architecture.md#cleared-reset-and-new-conversations)).
- The instructions go only to a live, verified session that runs with the configured settings
  ([session instruct](../reference/commands.md#session-instruct)).

## Limits

- The others are not told that a session left its role until their next startup message, such as at the
  next `session start` of the role (wk-0035).
- After Claude's or Vibe's `/clear` or Pi's `/new`, a session has no last message to compare with, so
  `session start` does not tell it of a changed role (`sessionsChanged` in
  [`src/launch/instructions/startupMessage.ts`](../../src/launch/instructions/startupMessage.ts)).
- Vibe after `/clear` and Pi after `/new` do not get the startup instructions again until the next launch or
  `session instruct`. The hook that shows them is only for Claude (`writeLaunchSettings` in
  [`src/launch/claude/launch.ts`](../../src/launch/claude/launch.ts)).
