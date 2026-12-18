# Registry

`registry.json` (schema 1) binds each role to its conversation on each harness. It lives in the
[state directory](configuration.md#state), normally `.coordination-kit/`, beside its lock
`registry.lock`.

| Field                             | Content                                                                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `1`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                |
| `harness`                         | `claude` or `codex`: the default harness for roles without an override.                                                                                     |
| `host`                            | `nativeProjectId` and `root` (relative to the root, normally `.`).                                                                                          |
| `roles.<key>`                     | `ownership`, `conversations` (`claude` and `codex`, each an ID or null), and optional `harness`, `branch`, `phase` and `activation`.                        |
| `operations.<app>`                | `busOwner` (a registered role key), optional `activation.marker` and `lastAdoption` (`at`, `version`, `cliSha256`, optional `integrity` and `evidenceRef`). |
| `transfers[]`                     | `marker`, `from`, `to`, `phase` (`source-held`, `accepted` or `active-confirmed`), `roles` and `checkpoint`.                                                |

- A role's worktree is derived from the configuration, never stored; see
  [role worktrees](configuration.md#role-worktrees). A `worktree` in a role entry is read and
  ignored, and the next write drops it.
- A role key has the address shape: `APP` for a single-role app and `APP/ROLE` otherwise, with
  slug parts. Every key must be a [configured role](configuration.md#apps-and-roles), and every
  `operations` key a configured app. The reserved `coordination-kit/operator` and
  `coordination-kit/watchdog` are refused.
- `ownership` other than `active`, or `phase` `held` or `source-held`, withholds wakes, and the
  phase refuses `join` with `session-held`, except from a handoff's target harness. A registry
  entry records a binding; it never proves that a session is running.
- Every writer holds `registry.lock`, rejects a changed `revision`, validates the result, writes
  durably and increments `revision`. Coordination Kit seeds the registry (`init`, or the first
  `join`) and otherwise writes only role entries and bindings, harness overrides and the keys
  `rename` changes, preserving every other field.

## How bindings change

Configuration and events name roles, never conversation IDs. Only these write bindings:

- [`join ADDRESS`](commands.md#join) binds a role with no conversation on its effective harness to
  the calling session and makes the session's harness the role's harness. A new role entry gets
  `ownership: "active"`. With no registry yet, it writes the first one, with the session's harness
  as the default.
- `join` after a Claude `/clear` replaces the cleared role's `conversations.claude` once the
  transcript proves the lineage. See [rebind after /clear](store.md#rebind-after-clear).
- `join ADDRESS --replace` replaces the role's conversation on its effective harness with the
  calling session's, for a session that has ended. Its `session.started` event records the
  replaced ID.
- `join ADDRESS` from the target harness of an open handoff records the role's conversation on
  that harness, leaving its effective harness unchanged.
- [`handoff complete`](commands.md#handoff-complete) makes the target harness effective for every
  role of the handoff; [`handoff cancel`](commands.md#handoff-cancel) restores each source.
- [`rename`](commands.md#rename) renames role keys, `operations` app IDs, bus owners and transfer
  roles, keeping each binding.
- In a project with one app at `.`, a wake to a Codex role whose conversation is archived rebinds
  the role to the one live Codex conversation in its working directory with the same name, when that
  conversation accepts input.

A role's effective harness is its `harness` override, else the top-level `harness`. An override
equal to the default is removed. The other harness's conversation IDs stay in place. A changed
revision during any of these writes is `registry-conflict`. See
[sessions and handoffs](store.md#sessions-and-handoffs).

Tools that seed or edit a registry directly use the [registry library](libraries.md#registry-library):
`createRegistry` writes revision 1 and refuses an existing file, and `updateRegistry` applies a
revision-checked change.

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
  "revision": 3,
  "root": "/srv/workspace",
  "stateDir": "/srv/workspace/.coordination-kit",
  "codexControlSocket": null,
  "remote": "origin",
  "apps": [
    {
      "app": "dashboard",
      "path": "/srv/dashboard",
      "branch": "main",
      "short": "dash",
      "name": "Dashboard",
      "brief": null
    },
    {
      "app": "workspace",
      "path": "/srv/workspace",
      "branch": "main",
      "short": "workspace",
      "name": "workspace",
      "brief": "/srv/workspace/docs/roles/workspace.md"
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
      "worktree": "/srv/dashboard/.worktrees/tech",
      "cwd": "/srv/dashboard/.worktrees/tech",
      "brief": "/srv/workspace/docs/roles/tech.md"
    },
    {
      "address": "workspace",
      "app": "workspace",
      "short": "workspace",
      "role": null,
      "default": true,
      "harness": "claude",
      "conversations": { "claude": "00000000-0000-4000-8000-000000000002", "codex": null },
      "worktree": "/srv/workspace/.worktrees/default",
      "cwd": "/srv/workspace/.worktrees/default",
      "brief": null
    }
  ]
}
```

- `revision` is the registry revision; `root` and `stateDir` are absolute real paths. `stateDir`
  is Coordination Kit's own state folder. Other kits derive theirs from `root`, as
  `<root>/.<kit>/`; see [kit state](configuration.md#kit-state).
- `remote` is the configured remote, `origin` unless set.
- `apps` lists every configured app with its absolute `path`, its checkout's
  [default branch](configuration.md#default-branch) `branch`, its
  [short name](configuration.md#apps-and-roles) `short`, its display `name`, and `brief`, the
  absolute path of its app [brief](configuration.md#role-briefs), or null when the file is missing
  or no brief root applies.
- Each role has its `address` (the role key: `APP/ROLE`, or `APP` for a single-role app), `app`,
  its app's `short`, `role` (null for a single-role app), `default` (true for the app's default role, and for the
  role of a single-role app), effective `harness`, both `conversations`
  (including a handoff target), and the absolute `worktree` and `cwd` derived as
  [role worktrees](configuration.md#role-worktrees) describes: `worktree` is
  `<app dir>/.worktrees/<role>`, `default` for a single-role app, and `cwd` is the app's directory
  inside it, which differs only for an app below its checkout's root. Both are reported whether or
  not they exist. `brief` is the absolute path of the declared role's own
  [brief](configuration.md#role-briefs), or null when the file is missing, no brief root applies
  or the role is the one role of an app without `roles`. A session's brief is its app's `brief`
  followed by this one.
- `codexControlSocket` is the [Codex control socket](#codex-control-socket) path when any role is
  on Codex or has a Codex conversation, else null.

Addresses select roles; `APP` selects every role of the app. Without one, every registered role
is listed. An unknown app or role is refused with `unknown-address`, and an address none of whose
roles is registered with `role-unregistered`.

## role check

[`role check [ADDRESS...]`](commands.md#role-check) checks each selected role, or every registered
role, without sending anything or needing a session:

```json
{
  "ok": false,
  "revision": 3,
  "roles": [
    {
      "address": "dashboard/tech",
      "harness": "codex",
      "conversation": "00000000-0000-4000-8000-000000000001",
      "bound": true,
      "exists": null,
      "socket": false,
      "ok": false,
      "problem": "socket-unavailable"
    }
  ]
}
```

| Field     | Meaning                                                                                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bound`   | The role has a conversation on its effective harness.                                                                                                                       |
| `exists`  | The harness has that conversation: one Claude transcript, or a Codex `thread/read` match. Null when unknown.                                                                |
| `socket`  | Codex only: the control socket answered. Null for Claude.                                                                                                                   |
| `problem` | `unregistered`, `unbound`, `conversation-missing`, `conversation-unknown`, `socket-unavailable`, `worktree-missing` (the derived working directory does not exist) or null. |

Claude roles are checked against the transcripts under `$CLAUDE_CONFIG_DIR/projects`, else
`$HOME/.claude/projects`. Codex roles share one control connection, opened only when a selected
bound role is on Codex. The command exits 0 when every role passes. Otherwise it prints the report
and exits 1; an unknown address is `unknown-address`, a missing registry
`registry-missing`, and a malformed address a usage error. See
[exit status](commands.md#output-and-exit-status).

## Ownership

Coordination Kit owns anything that needs a conversation ID: binding with `join`, `role list`,
`role check` and handoffs. Workspace Kit owns anything that needs a process or a terminal pane:
launching sessions, frontends and readiness of the running process. Neither `role list` nor
`role check` reports process or pane facts.

## Codex control socket

Wakes, `role list` and `role check` use `resolveCodexControlSocket({env, home?, controlSocket?})`:
an explicit option, then `CODEX_CONTROL_SOCKET`, then
`.codex/app-server-control/app-server-control.sock` under `home`, else `$HOME`. It returns
`{path, source}`, where `source` is `option`, `environment` or `managed`. Selection reads nothing,
and an invalid explicit path never falls back.
