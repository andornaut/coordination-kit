# Registry

`registry.json` (schema 1) binds each role to its conversation on each harness. It lives in the
[state directory](configuration.md#state), normally `.coordination-kit/`, beside its lock
`registry.lock`.

| Field                             | Content                                                                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `1`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                |
| `harness`                         | `claude` or `codex`: the default harness for roles without an override.                                                                                     |
| `host`                            | `nativeProjectId` and `root` (relative to the root, normally `.`).                                                                                          |
| `roles.<key>`                     | `ownership`, `conversations` (`claude` and `codex`, each a canonical UUID or null), and optional `harness`, `branch`, `phase` and `activation` (`marker`).  |
| `operations.<app>`                | `busOwner` (a registered role key), optional `activation.marker` and `lastAdoption` (`at`, `version`, `cliSha256`, optional `integrity` and `evidenceRef`). |
| `transfers[]`                     | `marker`, `from`, `to`, `phase` (`source-held`, `accepted` or `active-confirmed`) and `roles`.                                                              |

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
  otherwise writes only role entries and bindings, harness overrides and the keys `role rename`
  changes, preserving every other field. `init` seeds `harness` `codex` and an unbound `active`
  entry per role; the first `role join` without a registry seeds the session's harness and the
  joined role.

## How bindings change

Configuration and events name roles, never conversation IDs. Only these write bindings:

- [`role join ADDRESS`](commands.md#role-join) binds a role with no conversation on its effective harness to
  the calling session and makes the session's harness the role's harness. A new role entry gets
  `ownership: "active"`. With no registry yet, it writes the first one, with the session's harness
  as the default.
- `role join` after a Claude `/clear` replaces the cleared role's `conversations.claude` once the
  transcript proves the lineage. See [rebind after /clear](store.md#rebind-after-clear).
- `role join ADDRESS --replace` replaces the role's conversation on its effective harness with the
  calling session's, for a session that has ended. Its `session.started` event records the
  replaced ID.
- `role join ADDRESS` from the target harness of an open handoff records the role's conversation on
  that harness, leaving its effective harness unchanged.
- [`handoff complete`](commands.md#handoff-complete) makes the target harness effective for every
  role of the handoff; [`handoff cancel`](commands.md#handoff-cancel) restores each source.
- [`role rename`](commands.md#role-rename) renames role keys, `operations` app IDs, bus owners and transfer
  roles, keeping each binding.
- In a project with one app at `.`, a wake to a Codex role whose conversation is archived rebinds
  the role to the one live Codex conversation in its working directory with the same name, when that
  conversation accepts input.

A role's effective harness is its `harness` override, else the top-level `harness`. An override
equal to the default is removed. The other harness's conversation IDs stay in place. A changed
revision during any of these writes is `registry-conflict`. See
[sessions and handoffs](store.md#sessions-and-handoffs).

## Send-time resolution

Each send, wake and check reads the current registry; nothing is cached. The role's effective
harness selects the adapter, and `roles.<role>.conversations.<effective harness>` gives the
conversation. A missing or null ID means the role is unbound: a wake reports `recipient-unbound`,
never clearance.

## role list

[`role list [ADDRESS...]`](commands.md#role-list) prints the registered roles and their launch
facts as one JSON object. It needs no session and runs while roles are held.

```json
{
  "schema": 1,
  "revision": 3,
  "root": "/srv/workspace",
  "stateDir": "/srv/workspace/.coordination-kit",
  "codexControlSocket": null,
  "apps": [
    {
      "app": "dashboard",
      "path": "/srv/dashboard",
      "branch": "main",
      "short": "dash",
      "name": "Dashboard",
      "instructions": null
    },
    {
      "app": "workspace",
      "path": "/srv/workspace",
      "branch": "main",
      "short": "workspace",
      "name": "workspace",
      "instructions": "/srv/workspace/docs/roles/workspace.md"
    }
  ],
  "roles": [
    {
      "address": "dashboard/tech",
      "app": "dashboard",
      "short": "dash",
      "role": "tech",
      "default": true,
      "harness": "claude",
      "conversations": { "claude": "00000000-0000-4000-8000-000000000001", "codex": null },
      "cwd": "/srv/dashboard",
      "instructions": "/srv/workspace/docs/roles/tech.md"
    },
    {
      "address": "workspace",
      "app": "workspace",
      "short": "workspace",
      "role": null,
      "default": true,
      "harness": "claude",
      "conversations": { "claude": "00000000-0000-4000-8000-000000000002", "codex": null },
      "cwd": "/srv/workspace",
      "instructions": null
    }
  ]
}
```

- `revision` is the registry revision; `root` is the root's absolute real path and `stateDir` the
  absolute path of Coordination Kit's own state folder. Other kits derive theirs from `root`, as
  `<root>/.<kit>/`; see [kit state](configuration.md#kit-state).
- `apps` lists every configured app with its absolute `path`, its checkout's
  [default branch](configuration.md#remote-and-default-branch) `branch`, its
  [short name](configuration.md#apps-and-roles) `short`, its display `name`, and `instructions`,
  the absolute path of its [app instructions](configuration.md#instructions), or null when the
  file is missing.
- Each role has its `address` (the role key: `APP/ROLE`, or `APP` for a single-role app), `app`,
  its app's `short`, `role` (null for a single-role app), `default` (true for the app's default role, and for the
  role of a single-role app), effective `harness`, both `conversations`
  (including a handoff target), and `cwd`, the absolute path of its app's directory in the app's
  primary checkout, where the role works ([role directories](configuration.md#role-directories)).
  It is reported whether or not it exists. `instructions` is the absolute path of the declared
  role's own [instructions](configuration.md#instructions), or null when the file is missing or the
  role is the one role of an app without `roles`. A session's instructions are its app's
  `instructions` followed by these.
- `codexControlSocket` is the [Codex control socket](#codex-control-socket) path when any role is
  on Codex or has a Codex conversation, else null.

Addresses select roles; `APP` selects every role of the app. Without one, every registered role
is listed. An unknown app or role is refused with `address-unknown`, and an address none of whose
roles is registered with `role-unregistered`.

## role check

[`role check [ADDRESS...]`](commands.md#role-check) checks each selected role, or every registered
role, without sending anything or needing a session:

```json
{
  "schema": 1,
  "ok": false,
  "problems": [
    {
      "code": "codex-socket-unavailable",
      "message": "dashboard/tech: the Codex control socket does not answer",
      "subject": "dashboard/tech"
    }
  ],
  "revision": 3,
  "roles": [
    {
      "address": "dashboard/tech",
      "bound": true,
      "conversation": "00000000-0000-4000-8000-000000000001",
      "exists": null,
      "harness": "codex",
      "socket": false
    }
  ],
  "warnings": []
}
```

| Field      | Meaning                                                                                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bound`    | The role has a conversation on its effective harness.                                                                                                                      |
| `exists`   | The harness has that conversation: one Claude transcript, or a Codex `thread/read` match. Null when unknown or the role is unbound.                                        |
| `socket`   | Codex only: the control socket answered. Null for Claude and for an unbound role.                                                                                          |
| `problems` | At most one per failing role, its address as `subject`: `role-unregistered`, `role-unbound`, `conversation-missing`, `conversation-unknown` or `codex-socket-unavailable`. |

Claude roles are checked against the transcripts under `$CLAUDE_CONFIG_DIR/projects`, else
`$HOME/.claude/projects`. Codex roles share one control connection, opened only when a selected
bound role is on Codex. The command exits 0 when every role passes. Otherwise it prints the report
and exits 1; an unknown address is `address-unknown`, a missing registry
`registry-missing`, and a malformed address a usage error. See
[exit status](commands.md#output-and-exit-status).

## Ownership

Coordination Kit owns anything that needs a conversation ID: binding with `role join`, `role list`,
`role check` and handoffs. Workspace Kit owns anything that needs a process or a terminal pane:
launching sessions, frontends and readiness of the running process. Neither `role list` nor
`role check` reports process or pane facts.

## Codex control socket

Wakes, `role list` and `role check` use `$CODEX_CONTROL_SOCKET` when it is set, else
`$HOME/.codex/app-server-control/app-server-control.sock`. Selection reads nothing. A set
`CODEX_CONTROL_SOCKET` that is not a nonempty absolute path never falls back to the default:
`role list` exits 1 when it would report the socket, and `role check` reports each bound Codex
role as `codex-socket-unavailable`.
