---
title: Startup instructions
read-when: You change what a session is told at its start, after `/clear`, or when its crew or the kits change
updated: 2026-12-25
---

## Current state

Each session gets its startup instructions as a Coordination Kit message: its facts, the kits' commands, and
the app and crew instructions verbatim. The first message of a conversation has the whole text, and later
ones only the changes. `start` and `restart` send it, and so do `regroup` for a session that it brings to
its working directory and `rebind` after a Codex reset. `instruct` sends it on request, and `/clear` in
Claude shows the text again. See [startup instructions](../design/architecture.md#startup-instructions).

## Decisions

- The text has facts and commands, and no general rules. Coordination Kit owns those (wk-0028) and keeps
  them in the apps' `AGENTS.md` ([startup instructions](../design/architecture.md#startup-instructions)).
- The first line says why the message was sent, that it needs no reply and where the latest copy is
  (wk-0028), for a session that lost the text to a context compaction
  ([startup instructions](../design/architecture.md#startup-instructions)).
- After `restart`, a new message says that Workspace Kit restarted the session. The text names the
  permission mode, so that a changed one shows (wk-0034).
- The text does not name the kit versions, because no session has to act on them. `check` shows them
  (wk-0038).
- The text lists the crew's other sessions with their harness and the lead. `start` tells the running
  sessions of the selected crews when that list changed since their last message (wk-0035).
- Paths of instructions files are absolute (wk-0028).
- The file of a conversation's instructions keeps its name when its text changes, because the `/clear` hook
  of a running Claude session reads it
  ([cleared sessions](../design/architecture.md#cleared-and-reset-sessions)).
- Each message has a key, so that a repeated send does not arrive twice
  ([Coordination Kit interface](../design/architecture.md#coordination-kit-interface)).
- The instructions go only to a live, verified session that runs with the configured settings
  ([instruct](../reference/commands.md#instruct)).

## Limits

- The others are not told that a session left its crew until their next startup message, such as at the
  next `start` of the crew (wk-0035).
- After Claude's or Vibe's `/clear` or Pi's `/new`, a session has no last message to compare with, so
  `start` does not tell it of a changed crew (`crewChanged` in
  [`src/startup-message.ts`](../../src/startup-message.ts)).
- Vibe after `/clear` and Pi after `/new` do not get the startup instructions again until the next launch or
  `instruct`. The hook that shows them is only for Claude (`writeLaunchSettings` in
  [`src/claude-launch.ts`](../../src/claude-launch.ts)).
