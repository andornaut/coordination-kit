# Registry

`registry.json` (schema 2) lists the sessions of each crew. It lives in the
[state directory](configuration.md#state), normally `.coordination-kit/`, beside its lock
`registry.lock`. A missing file is an empty registry at revision 0; the first write creates it.

| Field                             | Content                                                                                                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `2`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                                                                                      |
| `sessions[]`                      | In joining order, except that a promoted session comes first in its crew; a crew's first session is its lead: `name`, `crew`, `harness`, `conversation`, `joinedAt`, and optional `clearedFrom`, `codexResetFrom` and `hookedAt`. |

- `harness` is `claude`, `codex`, `pi`, `pi-roam` or `vibe`, and `conversation` a canonical UUID. No two
  sessions share a name, or a harness and conversation.
- `crew` has the address shape: `APP` for a single-crew app and `APP/CREW` otherwise. It must be a
  [configured crew](configuration.md#apps-and-crews) (`registry-crew-unconfigured` otherwise,
  naming it). The reserved `coordination-kit/operator` and `coordination-kit/watchdog` are refused.
- `name` is the crew's base, else the lowest free `BASE-N` from 2. The base is the app ID for an
  app with one crew and `SHORT-CREW` for an app with several. It stays until the session leaves.
- A session's working directory is derived from the configuration, never stored; see
  [crew directories](configuration.md#crew-directories). Any other field is `registry-invalid`.
- `hookedAt`, for a Vibe session only, is when its start hook first ran: until then its
  conversation may not exist, and [crew check](commands.md#crew-check) reports `exists` false.
- A record never proves that a session runs; see [crews and wakes](commands.md#crews-and-wakes).
- Every writer holds `registry.lock`, rejects a changed `revision`, validates the result, writes
  durably and increments `revision`. A changed revision is `registry-conflict`.

## Clear chain

`clearedFrom` lists the conversations a Claude session was cleared from by proven `/clear`, a
Vibe session by a `clear` start, or a Pi session by `/new` in the same Pi process, oldest first: distinct canonical UUIDs, at most 16, keeping the newest. A Claude process keeps the ID it
was launched with after `/clear`, so a wake server whose launch ID is the session's conversation or
in this list serves that session. `codexResetFrom` records proven Codex reset predecessors from
[session rebind](commands.md#session-rebind) the same way; its last entry proves the source of an
exact retry.

## How sessions change

Configuration and events name crews, never conversation IDs. Only these write the registry:

- [`crew join`](commands.md#crew-join) adds a session, or with `--harness` and `--conversation`
  adds one for a launcher.
- The first command of a Claude conversation whose transcript proves its `/clear` from a session's
  conversation, directly or through several `/clear`s, moves that session to it and appends the old IDs
  to `clearedFrom`.
- A Vibe `clear` start moves the session its previous marker names and appends the old ID to
  `clearedFrom`.
- A Pi `/new` moves the session whose wake relay runs in the same Pi process, proven by its
  recorded frontend, and appends the old ID to `clearedFrom`; see [wake stream](commands.md#wake-stream).
- [`session rebind`](commands.md#session-rebind) moves a Codex session after a proven reset.
- [`crew leave`](commands.md#crew-leave) removes a session.
- [`crew promote`](commands.md#crew-promote) moves a session before the others of its crew, which makes it the lead.
- [`app rename` and `crew rename`](commands.md#app-rename-and-crew-rename) change each session's
  `crew`; [`app retire`](commands.md#app-retire) removes the app's sessions.

## Send-time resolution

Each send, wake and check reads the current registry; nothing is cached. A wake goes to the session
the messages are offered to, as [wakes](store.md#wakes) describe.

## Commands

[crew list](commands.md#crew-list) and [crew check](commands.md#crew-check) read the registry;
[how sessions change](#how-sessions-change) lists the commands that write it.
