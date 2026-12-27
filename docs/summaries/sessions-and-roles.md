---
title: Sessions and roles
read-when: You change roles, leads or who holds a work item, or how sessions are named, identified, verified or shown as blocked
---

## Current state

A project has one role without a name or several named ones. A session is a conversation of one harness and works at one
address, `PROJECT` or `PROJECT/ROLE`. The registry keeps the sessions, their names and conversations. The launch layer
finds each session's process and tmux pane, or asks the Pi Roam server, and reports the session as `live`, `stopped` or
`blocked`. See
[roles and sessions](../design/architecture.md#model).

## Decisions

### Roles

- A role has at most one session of each harness (wk-0043). The first is the lead (wk-0020), and
  `session lead` makes the session of another harness the lead. `session start --lead` starts or creates it first
  (ck-0289).
- A Claude session that the user archives in its app is stopped, and the next live session of its role leads for good.
  The archive is read from the transcript, never from the pane, where a conversation can quote it.
  See [archived sessions](../reference/commands.md#archived-sessions).
- No harness is a default or preferred (wk-0020). A plain `session start` resumes each session on its own harness
  (wk-0025).
- A session keeps its work items through a stop or a crash, but another session can take them while it does not run,
  or at any time with `work take --reassign`. No context is transferred. The startup instructions list the items that a session
  holds and those that others took (wk-0020).
- The commands and docs use the domain names of the kits, without aliases or compatibility code
  (wk-0020). Stored data keeps its names or ships with a migration
  ([conventions](../design/simplification.md#trust-and-metadata)).

### Names

- A session has one title in tmux, the Claude app, Codex, Pi and Pi Roam (wk-0016, wk-0022). Vibe has only
  the window title ([session names](../design/architecture.md#session-identity)).
- The title is the project ID, or the project's short name and the role when the project has several roles, without the harness.
  A role has one session per harness, so commands and text name a session by role and harness. Only JSON shows the
  registry's unique key, and no command takes it (ck-0291). A title has no
  workspace prefix, because the Claude app groups sessions by workspace already (wk-0015).
- A session keeps its key through a restart
  (wk-0028).
- The suffix of the tmux sessions is `tmuxSessionSuffix` (wk-0010), else it is derived from the root's
  directory name ([tmuxSessionSuffix](../reference/configuration.md#launch)). By default a workspace of one project has none (ck-0291).

### Identity

- A directory never identifies a session, because the sessions of a role share one. For Claude and Codex,
  the command line must name the conversation, or one that the session was cleared or reset from, and the
  pane must agree ([session identity](../design/architecture.md#session-identity)). The other harnesses
  are in [their summary](codex-vibe-pi-and-pi-roam.md).
- A session that cannot be verified is `blocked` ([session identity](../design/architecture.md#session-identity)).
  `status` reports one whose source cannot be read as `unknown`, and one that runs outside a pane as `live`
  ([`src/launch/status.ts`](../../src/launch/status.ts)). `session stop` can still end it, when exactly
  one process has its conversation ([stopping a session](../design/architecture.md#stopping)).
- Only the outermost harness process in a pane is its frontend, because an agent can run another harness,
  such as in a test. Two frontends beside each other stay ambiguous (wk-0033).
- A live Claude session that shows its question dialog is `live` with `waitsForAnswer`, which is no
  problem. Permission prompts and other dialogs with a highlighted numbered option make it `blocked` (wk-0031).

## Limits

- Nothing assigns work automatically (wk-0020). A session takes an item, or the operator or another session gives it one
  with [`work take --harness`](../reference/commands.md#work-take).
