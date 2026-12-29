# Registry

`registry.json` (schema 3) lists the sessions of each role. It lives in the
[state directory](configuration.md#state), normally `.coordination-kit/`, beside its lock
`registry.lock`. A missing file is an empty registry at revision 0; the first write creates it.

| Field                             | Content                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `3`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                                                       |
| `sessions[]`                      | In joining order, except that a role's lead comes first among the sessions of its role: `name`, `address`, `harness`, `conversation`, `joinedAt`, and optional `clearedFrom` and `codexResetFrom`. |

- `harness` is `claude`, `codex`, `pi`, `pi-roam` or `vibe`, and `conversation` a canonical UUID. No two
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
- Every writer holds `registry.lock`, rejects a changed `revision`, validates the result, writes
  durably and increments `revision`. A changed revision is `registry-conflict`.

## Clear chain

`clearedFrom` lists the conversations a Claude session was cleared from by proven `/clear`, a
Vibe session by `/clear`, or a Pi session by `/new` in the same Pi process, oldest first: distinct canonical UUIDs, at most 16, keeping the newest. A Claude process keeps the ID it
was launched with after `/clear`, so a connection whose launch ID is the session's conversation or
in this list is of that session. `codexResetFrom` records proven Codex reset predecessors from
[session observe](commands.md#session-observe) the same way; its last entry proves the source of an
exact retry.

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
- A Pi `/new` moves the session whose recorded [connection](messages.md#connection-file) is of the same Pi process,
  and appends the old ID to `clearedFrom`; see [wake next](commands.md#wake-next).
- [`session observe`](commands.md#session-observe) moves a Codex session after a proven reset.
- [`session remove`](commands.md#session-remove) removes a session.
- [`session lead`](commands.md#session-lead) moves a session before the others of its role, which makes it the lead.
- [`role remove`](commands.md#role-remove) removes the role's sessions and, when one role remains, changes
  the remaining sessions' `address` to `PROJECT`.
- [`project rename` and `role rename`](commands.md#project-rename-and-role-rename) change each session's
  `address`, and its `name` when the base changes; [`role add`](commands.md#role-add) changes the
  `address` of the sessions of a project's only role;
  [`project remove`](commands.md#project-remove) removes the project's sessions, and
  [`project add --move`](commands.md#projects-of-another-workspace) brings those of another workspace.

## Send-time resolution

Each send, wake and check reads the current registry; nothing is cached. A wake goes to the session
the messages are offered to, as [wakes](store.md#wakes) describe.

## Commands

[session list](commands.md#session-list) and [status](commands.md#status) read the registry;
[how sessions change](#how-sessions-change) lists the commands that write it.
