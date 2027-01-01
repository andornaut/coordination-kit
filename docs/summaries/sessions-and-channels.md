---
title: Sessions and channels
read-when: You change caller identity, joining, `/clear` handling, the wake service or how sessions are checked
---

## Current state

The registry lists the sessions of each role. A session is a harness and a conversation, with a name
unique in the root. `session join` adds or resumes a session, one wake service per user
announces wakes, and `status` diagnoses sessions. A session's wake file is
`.coordination-kit/wake/<name>.json` and its connection file is `<name>.connection.json` beside it.

## Decisions

- Access to the workspace is sufficient authority for routine commands (ck-0162). A session may
  act on the messages, questions and work of its role, and the operator on any record (ck-0184). A session of a project may
  also add roles to it and rename it and its roles. Any session of the workspace may add a project, and one of the
  coordinator may also move projects here, remove projects, roles and other sessions, and
  assign work. `work new`, `session lead`, `wake pause` and the launch commands, such as `session stop`, check no owner.
- A command that identifies its caller refuses one with the session variables of two harnesses as `caller-ambiguous`, except
  `msg send` and, in most cases, [in Vibe's shell](../reference/commands.md#identity). Only `msg send --from` names a sender. Commands that only read need no identity (ck-0184),
  except `msg list --peek`, which needs a session.
- Subagents act as their parent session (ck-0251). A Codex child thread acts as its nearest spawn
  ancestor that is a session, proven by the rollout files over at most eight generations.
- The first command that identifies an unregistered Claude conversation as its caller moves a session to it when
  transcripts prove its `/clear` from that session, directly or through several `/clear`s (ck-0251). `status`,
  `session list` and `check` move nothing. An entry with another origin, such as resume or compact, ends the proof.
- The move is written under the registry revision just read. A changed revision is retried once,
  then refused as `registry-conflict`. `session join` reports the move as `cleared` (ck-0251).
- The registry keeps up to 16 conversations a session was cleared from, because a Claude process
  keeps its launch ID after `/clear` (ck-0239).
- Wake and connection files are keyed by session name, so they stay through a `/clear` (ck-0251).
- One service per user replaces a watching process for each session. It knows no sessions or messages and runs `wake next` of
  the workspace's own kit, so an upgrade needs no restart of it ([division of work](../reference/service.md#division-of-work)).
- The service and its clients agree on a protocol number that is not the kit's version, so a mismatch is reported and never
  guessed ([compatibility](../reference/service.md#compatibility)).
- Claude Code takes a channel only from a server that it starts, so each Claude session keeps a small connector
  ([Claude connector](../reference/messages.md#claude-connector)).
- `wake next` finds the session at every run, by its launch conversation or the `/clear` chain (ck-0251).
- The transcript search covers every Claude project directory, because a session reached through
  another path stores its transcript elsewhere (ck-0051). An ID found in two directories proves
  nothing (ck-0249).
- The first run of a connection announces one wake if messages wait for the session, else none (ck-0252).
- `--hold-in DIR` holds wakes while the Claude process works in DIR, for sessions that start outside their project
  folder (ck-0278 D12).
- One process serves a session. Another one for the same session waits while the first lives (ck-0251).
- `status` reports whether each session runs, and warns when the conversation of a Claude, Codex, Grok or Vibe session is
  missing (ck-0251). A Codex
  control socket that exists but does not answer makes it exit 1, and a missing one is a warning.

## Limits

- The kit cannot tell a Claude, Grok or Pi subagent from its parent, because both have the same session ID
  (ck-0251).
