# Registry

`registry.json` (schema 3) lists the sessions of each role. It lives in the
[state directory](configuration.md#state), normally `.coordination-kit/`, beside its lock
`registry.lock`. A missing file is an empty registry at revision 0; the first write creates it.

| Field                             | Content                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `3`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                                                       |
| `sessions[]`                      | In joining order, except that a role's lead comes first among the sessions of its role: `name`, `address`, `harness`, `conversation`, `joinedAt`, and optional `clearedFrom` and `codexResetFrom`. |

- `harness` is `claude`, `codex`, `grok`, `pi`, `pi-roam` or `vibe`, and `conversation` a canonical UUID. No two
  sessions share a name, a harness and conversation, or an address and harness.
- `address` is `PROJECT` for a project with one role and `PROJECT/ROLE` otherwise, plus `/task-N` for a
  [one-off task](commands.md#one-off-tasks) of the role or `/WORK_ID` for the
  [one-off session of a work item](commands.md#one-off-sessions-for-work-items). The role must be a
  [configured role](configuration.md#projects-and-roles) (`registry-role-unconfigured` otherwise,
  naming it). The [reserved addresses](configuration.md#projects-and-roles) are refused.
- `name` is the session's [key](commands.md#sessions): the role's base, else `BASE-HARNESS` when another session has that. The base is the project ID for a
  project with one role and `SHORT-ROLE` for a project with several. For a one-off session it is the base plus `-task-N` or `-WORK_ID`, or
  the work ID alone when that begins with the base and a dash, else a UUID when that is taken or over 64 characters. It stays until the session is removed
  or a rename changes the base.
- A session's working directory is derived from the configuration, never stored; see
  [working directories](configuration.md#working-directories). Any other field is `registry-invalid`.
- A record never proves that a session runs; see [sessions](commands.md#sessions).
- Every writer holds `registry.lock`, validates the result, writes durably and increments `revision`. A writer whose
  change depends on an earlier read refuses a registry that changed since with `registry-conflict`.

## Clear chain

`clearedFrom` keeps up to 16 distinct predecessor conversation IDs (canonical UUIDs), oldest first.
It retains the newest 16 after a verified Claude `/clear`, a Vibe `/clear`, a Grok `/new` or `/fork` or a Pi `/new` in the same process.
Claude keeps its launch ID after `/clear`. A connection belongs to the session if its launch ID matches
the current conversation or an entry in this list.

`codexResetFrom` uses the same rules for predecessors verified by
[session observe](commands.md#session-observe). The last entry proves the source of an exact retry.

## How sessions change

Only these write the registry:

- [`session join`](commands.md#session-join) adds a session, or with `--harness` and `--conversation`
  adds another session, as `session start` does. It replaces the record of a stopped session on the same harness, keeping its name and place.
- A `/clear` in a Claude session that `session start` launched moves the session to the new conversation at once,
  and appends the old ID to `clearedFrom`; see [rebind after /clear](store.md#rebind-after-clear).
- A `/resume` in such a session, or in a Pi session, of a conversation in its `clearedFrom` moves the session back to
  that one, and the conversation that it left takes its place in `clearedFrom`.
- The first command of a Claude conversation whose transcript proves its `/clear` from a session's
  conversation, directly or through several `/clear`s, moves that session to it and appends the old IDs
  to `clearedFrom`.
- The start of a stopped Vibe session in which `/clear` started a new conversation moves the session to that and
  appends the old ID to `clearedFrom`.
- The first command of a Grok conversation that a `/new` or `/fork` opened in the window of a session moves that session
  to it and appends the old ID to `clearedFrom`.
- A Pi `/new` moves the session whose recorded [connection](messages.md#connection-file) is of the same Pi process,
  and appends the old ID to `clearedFrom`; see [wake next](commands.md#wake-next).
- [`session observe`](commands.md#session-observe) moves a Codex session after a proven reset.
- [`session remove`](commands.md#session-remove) removes a session. The kit removes a
  [one-off session](commands.md#one-off-tasks) when it stops after its task or work item is finished.
- [`session lead`](commands.md#session-lead) moves a session before the others of its role, which makes it the lead.
- [`role remove`](commands.md#role-remove) removes the role's sessions and, when one role remains, changes
  the remaining sessions' `address` to `PROJECT`.
- [`project rename` and `role rename`](commands.md#project-rename-and-role-rename) change each session's
  `address`, and its `name` when the base changes; [`role add`](commands.md#role-add) changes the
  `address` of the sessions of a project's only role;
  [`project remove`](commands.md#project-remove) removes the project's sessions, and
  [`project add --move`](commands.md#projects-of-another-workspace) brings those of another workspace.
- [`workspace move`](commands.md#workspace-move) takes the registry to the new root.

## Send-time resolution

Each send, wake and check reads the current registry; nothing is cached. A wake goes to the session
the messages are offered to, as [wakes](store.md#wakes) describe.

## Commands

[session list](commands.md#session-list) and [status](commands.md#status) read the registry;
[how sessions change](#how-sessions-change) lists the commands that write it.
