# Registry

`registry.json` (schema 1) binds each role to its conversation on each harness. It lives in the
[state directory](configuration.md#state), normally `.coordination-kit/`, beside its lock
`registry.lock`.

| Field                             | Content                                                                                                                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `1`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                                                        |
| `harness`                         | `claude`, `codex` or `mistral`: the default harness for roles without an override.                                                                                                                  |
| `host`                            | `nativeProjectId` and `root` (relative to the root, normally `.`).                                                                                                                                  |
| `roles.<key>`                     | `ownership`, `conversations` (`claude`, `codex`, `mistral`, each a canonical UUID or null), and optional `harness`, `branch`, `phase`, `activation` (`marker`) and `clearedFrom`, `codexResetFrom`. |
| `operations.<app>`                | `busOwner` (a registered role key), optional `activation.marker` and `lastAdoption` (`at`, `version`, `cliSha256`, optional `integrity` and `evidenceRef`).                                         |
| `transfers[]`                     | `marker`, `from`, `to`, `phase` (`source-held`, `accepted` or `active-confirmed`) and `roles`.                                                                                                      |

- `host.nativeProjectId` is existing registry metadata. Codex recovery and reset verification
  derive the native project from the exact predecessor thread.
- A role's working directory is derived from the configuration, never stored; see
  [role directories](configuration.md#role-directories). Any other field is `registry-invalid`.
- A role key has the address shape: `APP` for a single-role app and `APP/ROLE` otherwise, with
  slug parts. Every key must be a [configured role](configuration.md#apps-and-roles)
  (`registry-role-unconfigured` otherwise, naming the key), and every `operations` key a
  configured app. The reserved `coordination-kit/operator` and `coordination-kit/watchdog` are
  refused.
- `ownership` other than `active`, or `phase` `held` or `source-held`, withholds wakes, and the
  phase refuses `role join` with `session-held`, except from a handoff's target harness. A registry
  entry records a binding; it never proves that a session is running.
- Every writer holds `registry.lock`, rejects a changed `revision`, validates the result, writes
  durably and increments `revision`. Coordination Kit seeds the registry at revision 1 and
  otherwise writes only role entries and bindings, harness overrides, the keys `role rename`
  changes and the entries `role retire` removes, preserving every other field. `init` seeds `harness` `codex` and an unbound `active`
  entry per role; the first `role join` without a registry seeds the session's harness and the
  joined role.

## Clear chain

`clearedFrom` lists the conversations the role's Claude binding was cleared from by proven `/clear`
rebinds, oldest first: distinct canonical UUIDs, at most 16, keeping the newest. A Claude process
keeps the ID it was launched with after `/clear`, so a running session whose launch ID is the
current Claude conversation or in this list is the role's session. Every other change of the
Claude binding (a first bind, `role join --replace`, a handoff target's join on Claude) and every
change of the role's effective harness removes the field. An absent field is an empty chain;
registries written before 23.3.0 have none, and nothing migrates them.

## How bindings change

Configuration and events name roles, never conversation IDs. Only these write bindings:

- [`role join ADDRESS`](commands.md#role-join) binds a role with no conversation on its effective harness to
  the calling session and makes the session's harness the role's harness. A new role entry gets
  `ownership: "active"`. With no registry yet, it writes the first one, with the session's harness
  as the default.
- `role join` after a Claude `/clear` replaces the cleared role's `conversations.claude` once the
  transcript proves the lineage, and appends the replaced ID to the role's `clearedFrom`. See
  [rebind after /clear](store.md#rebind-after-clear).
- `role join ADDRESS --replace` replaces the role's conversation on its effective harness with the
  calling session's, for a session that has ended. Its `session.started` event records the
  replaced ID.
- `role join ADDRESS` from the target harness of an open handoff records the role's conversation on
  that harness, leaving its effective harness unchanged; the store records the session as the
  handoff's target.
- [`handoff complete`](commands.md#handoff-complete) makes the target harness effective for every
  role of the handoff; [`handoff cancel`](commands.md#handoff-cancel) restores each source.
- [`role rename`](commands.md#role-rename) renames role keys, `operations` app IDs, bus owners and transfer
  roles, keeping each binding.
- [`role retire`](commands.md#role-retire) removes an app's role keys with their bindings, its
  `operations` entry and its roles in confirmed transfers.
- In a project with one app at `.`, a wake to a Codex role whose conversation is archived rebinds
  the role to the one live Codex conversation in its working directory with the same name and
  native project membership, when that conversation accepts input.

A role's effective harness is its `harness` override, else the top-level `harness`. An override
equal to the default is removed. The other harness's conversation IDs stay in place. A changed
revision during any of these writes is `registry-conflict`. See
[sessions and handoffs](store.md#sessions-and-handoffs).

`codexResetFrom` records proven Codex reset predecessors from `role rebind`, oldest first, at
most 16, omitted when empty. An unrelated Codex binding change or harness flip clears the chain.
The last entry proves the source of an exact retry after the registry has selected the new ID.

## Send-time resolution

Each send, wake and check reads the current registry; nothing is cached. The role's effective
harness selects the adapter, and `roles.<role>.conversations.<effective harness>` gives the
conversation. A missing or null ID means the role is unbound: a wake reports `recipient-unbound`,
never clearance.

## Commands

[role list](commands.md#role-list) and [role check](commands.md#role-check) read the registry;
[how bindings change](#how-bindings-change) lists the commands that write it.
