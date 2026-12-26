---
title: Sessions and crews
read-when: You change how sessions are selected, named, identified, verified or shown as blocked
updated: 2026-12-25
---

## Current state

A crew is one role in an app, and its sessions are conversations of one harness each. Coordination Kit
keeps the crews, sessions, names and conversations, and Workspace Kit reads them with `crew list`.
Workspace Kit finds each session's process and tmux pane, or asks the Pi Roam server, and reports the
session as `live`, `stopped` or `blocked`. See
[crews and sessions](../design/architecture.md#crews-and-sessions).

## Decisions

### Crews

- A crew has at most one session of each harness (wk-0043). The first is the lead (wk-0020), and
  `start --harness H --lead` hands the lead to another harness, whose session it creates when there is
  none (wk-0043).
- No harness is a default or preferred (wk-0020). A plain `start` resumes each session on its own harness
  (wk-0025).
- A work item belongs to a session only while that session runs. After a stop or a crash another session
  can take it, and no context is transferred. The startup instructions list the items that a session
  holds and those that others took (wk-0020).
- The commands and docs use the domain names of the three kits, without aliases or compatibility code
  (wk-0020). Stored data keeps its names or ships with a migration
  ([conventions](../guides/development.md#conventions)).

### Names

- A session has one name in tmux, the Claude app, Codex, Pi and Pi Roam (wk-0016, wk-0022). Vibe has only
  the window name ([session names](../design/architecture.md#session-names)).
- The first session has the crew's plain name, and later ones add a number (wk-0020). A name has no
  workspace prefix, because the Claude app groups sessions by workspace already (wk-0015).
- Coordination Kit owns the names and their limits (wk-0009). A session keeps its name through a restart
  (wk-0028).
- The suffix of the tmux sessions is `tmuxSessionSuffix` (wk-0010), else it is derived from the root's
  directory name ([tmuxSessionSuffix](../reference/configuration.md#tmuxsessionsuffix)). The user decided
  to keep this default (wk-0038).

### Identity

- A directory never identifies a session, because the sessions of a crew share one. For Claude and Codex,
  the command line must name the conversation, or one that the session was cleared or reset from, and the
  pane must agree ([session identity](../design/architecture.md#session-identity)). The other harnesses
  are in [their summary](codex-vibe-pi-and-pi-roam.md).
- A session that cannot be verified is `blocked`
  ([session identity](../design/architecture.md#session-identity)). `stop` can still end it, when exactly
  one process has its conversation ([stopping a session](../design/architecture.md#stopping-a-session)).
- Only the outermost harness process in a pane is its frontend, because an agent can run another harness,
  such as in a test. Two frontends beside each other stay ambiguous (wk-0033).
- A live Claude session that shows its question dialog is `live` with `waitsForAnswer`, which is no
  problem. Permission prompts and unknown dialogs make it `blocked` (wk-0031).

## Limits

- Sessions take work items themselves. Nothing assigns work automatically (wk-0020).
