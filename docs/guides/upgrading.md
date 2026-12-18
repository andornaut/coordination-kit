# Upgrade Workspace Kit

## Upgrade during planned downtime

1. Record pins, bindings, pending decisions, holds, delivery controls, schedules,
   and cursors. For an app-only update, drain that app's delivery.
2. Park affected workspace writers. Stop the workspace's Delivery Kit runner
   with the installed Delivery Kit's `stop --root ROOT` (`runner stop --app ID`
   for each app before Delivery Kit 15). Verify the resident
   exited, both locks are free, and admitted gates, CI watches, and reporting
   have drained. See the [Delivery Kit supervision reference](https://github.com/andornaut/delivery-kit/blob/v17.0.0/docs/reference/runner.md#supervision)
   and [upgrade guide](https://github.com/andornaut/delivery-kit/blob/v17.0.0/docs/guides/upgrading.md).
3. For selected state, use the matching offline reader and preserve historical
   verification and export access. Clear retired pins only during a qualified
   migration.
4. Apply the exact qualified package set and configuration. Declare each app
   under `apps` in `coordination-kit.json` (a standalone project is one app at
   `.`), with a `short` name for each app whose ID should not name its sessions. Verify versions and
   recorded state before restarting.
5. Resume the recorded bindings. Use `workspace-kit start` for managed runners
   and the existing supervisor for external ones. Verify runner identities,
   singleton locks, controls, and cursors. Verify the next scheduled receipt.

## Upgrade to 0.17.0

Workspace Kit 0.17.0 requires Delivery Kit 17 (`>=17.0.0 <18.0.0`), and
`check` reports Delivery Kit 16 as outside the peer range. Apply the
[Delivery Kit 17.0 upgrade](https://github.com/andornaut/delivery-kit/blob/v17.0.0/docs/guides/upgrading.md#upgrading-to-170)
during the planned downtime: stop the runner with Workspace Kit 0.16.0 and
Delivery Kit 16, install Delivery Kit 17 and Workspace Kit 0.17.0 together,
and convert each app's `delivery-kit.json` as that guide describes. Then run
`workspace-kit check` and `start`. `workspace-kit.json` and the Workspace Kit
reports are unchanged.

## Upgrade to 0.16.0

Workspace Kit 0.16.0 requires Coordination Kit 20.3.2 (`>=20.3.2 <21.0.0`),
which reports each app's brief and each declared role's own brief. Apply the
[Coordination Kit 20.3.2 upgrade](https://github.com/andornaut/coordination-kit/blob/v20.3.2/docs/guides/upgrading.md#upgrade-to-coordination-kit-2032)
and these changes during step 4 of the planned downtime.

1. Install Coordination Kit 20.3.2 or later with Workspace Kit 0.16.0. An
   earlier Coordination Kit is outside the peer range, and its `role list`
   output, which lacks each app's `brief`, is refused.
2. Adopt the Coordination Kit 20.3.2 brief layout. `briefRoot` now names the
   directory that holds the briefs, and an app's own `briefRoot` overrides the
   top-level one. Each role an app declares in `roles` needs `<role>.md` there,
   and `<app id>.md` is an optional app brief for every role of the app. An app
   without declared roles needs no brief; its former brief becomes its app
   brief. For a workspace that kept every brief under `docs/roles/` with
   `"briefRoot": "."`, set `"briefRoot": "docs/roles"`; the files keep their
   paths. `check` fails with Coordination Kit's `brief-root-missing`,
   `brief-missing` or `brief-name-conflict` finding until each declared role
   has its brief. A startup brief now adds the app brief under
   `## App brief: PATH` before the role's own brief under
   `## Role brief: PATH`; see
   [Startup briefs](../reference/workspace-configuration.md#startup-briefs).
   Each changed brief and its orientation message ID change once, and the next
   `start` or `brief --send` sends a new orientation.
3. Convert `workspace-kit.json` to schema 3. Move `sessions.namespace` to
   `tmux.namespace`, `sessions.claudeRemoteControl` to `claude.remoteControl`
   and `sessions.claudeRemoteControlTitlePrefix` to
   `claude.remoteControlTitlePrefix`, then delete `sessions`. Values and
   defaults are unchanged, and so is `delivery`. A schema 2 file or a
   `sessions` key is now a settings error that names each old key's new place.
   See [Workspace Kit settings](../reference/workspace-configuration.md#workspace-kit-settings).

   Before:

   ```json
   {
     "schema": 2,
     "sessions": {
       "namespace": "games",
       "claudeRemoteControl": true,
       "claudeRemoteControlTitlePrefix": "games"
     },
     "delivery": { "managed": true, "notify": ["games-workspace"] }
   }
   ```

   After:

   ```json
   {
     "schema": 3,
     "tmux": { "namespace": "games" },
     "claude": { "remoteControl": true, "remoteControlTitlePrefix": "games" },
     "delivery": { "managed": true, "notify": ["games-workspace"] }
   }
   ```

   Reports are unchanged: each session still reports `remoteControl` and
   `remoteControlTitle`.

A workspace that upgrades from 0.14 straight to 0.16.0 also applies
[Upgrade to 0.15.0](#upgrade-to-0150), with two differences: it uses the
brief layout of step 2 in place of the 0.15.0 brief paths, and it makes the
0.15.0 settings changes in schema 3, so `sessions.remoteControl` moves to
`claude.remoteControl` and `sessions.claudeModel` is deleted with `sessions`.

## Upgrade to 0.15.0

Workspace Kit 0.15.0 requires Coordination Kit 20.3 (`>=20.3.0 <21.0.0`),
which reports each role's brief document. Apply the
[Coordination Kit 20.3 upgrade](https://github.com/andornaut/coordination-kit/blob/v20.3.0/docs/guides/upgrading.md#upgrade-to-coordination-kit-203)
and these changes during step 4 of the planned downtime. See
[Workspace Kit settings](../reference/workspace-configuration.md#workspace-kit-settings).

1. Install Coordination Kit 20.3.0 or later with Workspace Kit 0.15.0. An
   earlier Coordination Kit is outside the peer range, and its `role list`
   output, which lacks each role's `brief`, is refused.
2. Rename `sessions.remoteControl` to `sessions.claudeRemoteControl`. The value
   and the `true` default are unchanged, and it still controls only Claude's
   `--remote-control`. Codex Remote Control belongs to the Codex app-server
   daemon, which Workspace Kit does not manage. The old key is now a settings
   error that tells you to rename it.
3. Delete `sessions.claudeModel`. `start` no longer passes `--model` to Claude;
   choose the model in Claude's own settings or with `/model`. The key is now a
   settings error that tells you to delete it.
4. Delete `delivery.sshAgent`. The Delivery Kit runner always starts without
   `SSH_AUTH_SOCK`, as `checkout` did, so its pushes use the repository's SSH
   configuration, such as a key or an `IdentityAgent` in the SSH config. Before
   you restart a runner that used `inherit` or `desktop`, make sure each app's
   remote pushes without an agent socket. The key is now a settings error that
   tells you to delete it.
5. Delete `briefs`, the role catalog. The key is now a settings error that
   tells you to delete it. A startup brief now carries only live facts, followed
   by the role's brief document; see
   [Startup briefs](../reference/workspace-configuration.md#startup-briefs).
   Move role responsibilities, boundaries and shared protocol into the
   Markdown briefs that Coordination Kit reports, or into the workspace's own
   documentation. Use the
   [Coordination Kit 20.3.2 brief layout](https://github.com/andornaut/coordination-kit/blob/v20.3.2/docs/guides/upgrading.md#upgrade-to-coordination-kit-2032),
   which replaces 20.3.0's `<briefRoot>/docs/roles/` paths and which
   Workspace Kit 0.16.0 requires; see [Upgrade to 0.16.0](#upgrade-to-0160).
   A brief no longer lists registered contacts; sessions read the other roles
   from `coordination-kit role list`. The brief text changes, so each role's brief
   and orientation message ID change once, and the next `start` or
   `brief --send` sends a new orientation.
6. Update report readers. `status`, `brief` and `start` no longer report a
   session's `tools`, and `status` no longer adds a problem for a missing
   frontend, `tmux` or `flock` binary.
7. Replace `--no-brief` with `--held` in scripts and handoff procedures, for
   example `workspace-kit start ADDRESS --harness claude --held --new`. The
   behaviour is unchanged. `--no-brief` is now a usage error (exit 2) that
   names `--held`.

A workspace that upgrades from 0.13 straight to 0.15.0 also applies
[Upgrade to 0.14.0](#upgrade-to-0140), including deleting `sessions.windows`.

## Upgrade to 0.14.0

Workspace Kit 0.14.0 requires Coordination Kit 20.2 (`>=20.2.0 <21.0.0`),
which reports each app's short name and derives each role's worktree. Apply the
[Coordination Kit 20.2 upgrade](https://github.com/andornaut/coordination-kit/blob/v20.2.0/docs/guides/upgrading.md#upgrade-to-coordination-kit-202)
and these changes during step 4 of the planned downtime:

1. Install Coordination Kit 20.2.0 or later with Workspace Kit 0.14.0. An
   earlier Coordination Kit is outside the peer range, and its `role list`
   output, which lacks `short`, is refused.
2. Delete `sessions.windows` from `workspace-kit.json`. It is now a settings
   error that tells you to delete it. Session names come from each app's short
   name: `<short>-<role>` for a role of an app with named roles and `<short>`
   for a single-role app. Set `apps[].short` in `coordination-kit.json` for
   each app whose ID should not be the name, such as `"short": "ada"`. See
   [Session names](../reference/workspace-configuration.md#session-names).
   `check` reports two selected roles whose names collide in one tmux session.
3. The tmux window, the Claude `--name` and the Remote Control title change
   for each role whose derived name differs from its current window name,
   including every role that used the former `app_<app>_<address>` and
   `role_<address>` defaults. A frontend takes its names when it launches, so
   stop those sessions with `workspace-kit stop ADDRESS` during the upgrade and
   start them afterwards. Close each stopped session's old window first, so
   that `start` creates the window under its new name instead of relaunching in
   the old one.
4. `start` names each Codex thread it launches or keeps live after its session
   through the Codex control socket. See
   [Codex thread names](../reference/workspace-configuration.md#codex-thread-names).
5. `start` creates a missing role worktree before it launches the role, on the
   role's existing local branch or a new branch from `main`, and reports the
   role as blocked when it cannot. `check` reports a missing worktree as
   `ROLE: worktree missing: PATH; start creates it`, and `status` reports
   `ROLE: worktree missing: PATH` in place of
   `registered root or worktree missing`. See
   [Role worktrees](../reference/workspace-configuration.md#role-worktrees).
6. Single-role apps, such as each kit and the workspace role, now run in
   `<app dir>/.worktrees/default` instead of the app's checkout or
   `.worktrees/coordinator`. With their sessions stopped, move an existing kit
   worktree with
   `git -C KIT worktree move .worktrees/coordinator .worktrees/default`, as the
   [Coordination Kit guide](https://github.com/andornaut/coordination-kit/blob/v20.2.0/docs/guides/upgrading.md#move-each-role-to-its-worktree)
   describes; otherwise `start` creates `.worktrees/default` on a new
   `default` branch. A live session still in its old directory is reported as
   blocked until it is restarted. If a Claude conversation does not resume
   from the new directory, start a new session there and run
   `coordination-kit join ADDRESS --replace`.
7. Update report readers. The `start` report adds `problems` and exits 1 when
   it lists any. A role's `start` result may add `worktree`
   (`{"action": "created", "path", "branch"}`, with `"from": "main"` for a new
   branch) and, for Codex, `nameStatus` (`set`, `unchanged` or `failed`) with
   `nameReason`.

## Upgrade to 0.13.0

Workspace Kit 0.13.0 requires Delivery Kit 16. Apply the
[Delivery Kit 16.0 upgrade](https://github.com/andornaut/delivery-kit/blob/v16.0.0/docs/guides/upgrading.md#upgrading-to-160)
during the planned downtime: stop the runner with Workspace Kit 0.12.0 and
Delivery Kit 15, install Delivery Kit 16 and Workspace Kit 0.13.0 together,
and pause each app that has a `delivery-kit.json` and no control record but
must not deliver yet, because Delivery Kit 16 enables it when the runner first
claims it. Then run `workspace-kit check` and `start`. Update report readers
for these changes:

1. `status` reports `delivery.runner` without `drained`; read `idle`. It adds
   `notify`, the runner's `--notify` addresses, or `null` unless its identity
   is current.
2. When Delivery Kit refuses `start` (exit 3) because a runner already holds
   the root's locks, `start` reports the runner as `blocked` with a reason
   that starts `Delivery Kit refused to start` and quotes Delivery Kit's
   stderr.
3. A blocked runner `stop` reason says `did not verify an idle stop` instead
   of `did not verify a drained stop`.

## Upgrade to 0.12.0

Workspace Kit 0.12.0 needs a configuration change only for a session name that
breaks the tmux name rule. Update scripts and report readers for these changes:

1. A refusal prints `{"error": CODE, ...}` on stderr without `schema`, as
   Coordination Kit and Delivery Kit do, for example
   `{"error": "unknown-address", "address": "nobody"}`. It still exits 3.
2. `brief --send` exits 1 when it reports a brief as `not-sent` or
   `unavailable`.
3. `workspace-kit.json` applies the
   [tmux name rule](../reference/workspace-configuration.md#workspace-kit-settings)
   to `sessions.namespace` and `sessions.windows`. A `.` in either is a
   settings error that `check` reports, where `start` and `status` used to
   fail. A namespace inferred from the root's directory name replaces `.` with
   a hyphen: a root named `my.app` uses `my-app`.
4. Briefs print the Coordination Kit command as `node 'CLI' --root 'ROOT'`
   instead of `COORDINATION_KIT_ROOT='ROOT' node 'CLI'`. The join step for a
   fresh handoff target and the refusal for a Codex target use the same form.
   The brief text changes, so each role's brief and orientation message ID
   change once, and the next `start` or `brief --send` sends a new orientation.
5. Writing a brief needs the Coordination Kit CLI installed at the workspace
   root inside the peer range. Without it, `brief` and `start` fail with the
   reason instead of printing a path.
6. Delivery Kit no longer inherits `COORDINATION_KIT_ROOT` or
   `DELIVERY_KIT_ROOT` from the caller. Workspace Kit runs it with `--root`.
7. When the Delivery Kit status call fails, `status` reports
   `delivery.runner` as `{"status": "unavailable", "reason": REASON}` and adds
   the problem `delivery-kit status unavailable: REASON`. A blocked runner stop
   and an `unavailable` orientation also name the failure in `reason`.
8. `workspace-kit --version` prints the package version, and
   `--version --json` adds the CLI digest.
9. `start` creates each missing window at its alphabetical place in the tmux
   session and no longer swaps registered windows into order afterwards.
   Existing windows keep their places.
10. The package is MIT licensed and ships `LICENSE` and the docs.

## Upgrade to 0.11.1

Workspace Kit 0.11.1 needs no configuration change. `start ADDRESS --harness
claude --no-brief --new` now launches a fresh Claude conversation for a role
with no conversation on Claude, for Coordination Kit 20 handoffs; see
[Prepare a handoff target](session-operations.md#prepare-a-handoff-target).

## Upgrade to 0.11.0

Workspace Kit 0.11.0 requires Coordination Kit 20 and Delivery Kit 15. Apply
these changes during step 4 of the planned downtime. See the
[Coordination Kit 20 upgrade](https://github.com/andornaut/coordination-kit/blob/v20.0.0/docs/guides/upgrading.md#upgrade-to-coordination-kit-20)
and the
[Delivery Kit 15.0 upgrade](https://github.com/andornaut/delivery-kit/blob/v15.0.0/docs/guides/upgrading.md#upgrading-to-150).

1. Install both kits before restarting. Workspace Kit reads roles, the state
   directory, pending questions and the wake pause only through the
   [Coordination Kit CLI](../reference/workspace-configuration.md#coordination-kit-interface).
   It no longer reads `.coordination-kit/registry.json` or
   `coordination-kit.json`, and imports no Coordination Kit modules.
2. Convert `workspace-kit.json` to
   [schema 2](../reference/workspace-configuration.md#workspace-kit-settings);
   any other schema is refused. Set `"schema": 2` and move every delivery
   setting into `delivery`: `managed` is `true` where `deliveryStartup` or
   `delivery.startup` was `coordinator` (or a per-app map of it) and `false`
   otherwise, `deliveryNotify` becomes `notify` and `deliverySshAgent`
   becomes `sshAgent`. Move every key of `roles.json` except its `schema`
   into `briefs` and delete `roles.json`. Remove `sessions.claudeChannel`: the wake
   channel's MCP server is now always named `coordination-kit`, and each
   Claude session gets it at its next `start`.
3. One Delivery Kit runner per workspace schedules every delivery app.
   Workspace Kit runs the Delivery Kit installed at the workspace root as
   `COMMAND --root ROOT`, and `start` adds one `--notify` per
   `delivery.notify` entry. Keep Delivery Kit at the workspace root. App
   checkouts no longer need it. Delete `delivery-workspace.json`. Give each app's
   `delivery-kit.json` the `app` and `name` that Delivery Kit 15 requires,
   and remove its `schedule.timezone` and report recipients. Delivery Kit is
   now a required peer, and `check` reports a missing install as a problem and
   no longer reports `kits.deliveryKitOptional`. See
   [Delegated runner startup](../reference/workspace-configuration.md#delegated-runner-startup).
4. Move kit state to sibling folders at the root, following
   [State and configuration](../reference/workspace-configuration.md#state-and-configuration).
   With runners stopped, move each `var/apps/APP/bus` to
   `.delivery-kit/apps/APP/bus`. With sessions stopped, delete Workspace Kit's
   old `workspace-lifecycle.lock`, `session-resume.lock`, `session-briefs/`
   and `session-frontends/` from `.coordination-kit/`; `start` writes them
   again under `.workspace-kit/`. Ignore `/.*-kit/` (or `.delivery-kit/` and
   `.workspace-kit/`) in Git. Workspace Kit no longer uses the registry's
   `operations.<app>.busOwner`.
5. Workspace Kit is a CLI only. The `@andornaut/workspace-kit/sessions` and
   `@andornaut/workspace-kit/start` exports are removed; host integrations
   run `workspace-kit` commands and read their JSON reports.
6. Update scripts for the new command line. Removed forms are usage errors
   with no aliases:

   | Removed                           | Replacement                                       |
   | --------------------------------- | ------------------------------------------------- |
   | `--role ROLE` on any command      | Positional `ADDRESS`, for example `start ADDRESS` |
   | `resume --role ROLE`              | `start ADDRESS`                                   |
   | `resume --role ROLE --held --new` | `start ADDRESS --no-brief --new`                  |
   | `--held`                          | `--no-brief`                                      |
   | `brief --dispatch`                | `brief --send`                                    |

   An `APP` address selects all of the app's roles and `APP/ROLE` selects
   one role. `start ADDRESS...` and `start --no-brief` leave the runner alone,
   and `start --no-brief` leaves wakes paused.

7. `status` runs `coordination-kit role check` and reports it as
   `roleCheck`, with the runner as `delivery.runner`, and `check` runs
   `delivery-kit check` and reports it as `delivery.check`. Workspace Kit no
   longer probes the Codex control socket: the report's `socket` object is
   now the path `codexControlSocket`. Socket and binding failures still block
   `start` and `brief --send`, now through
   `coordination-kit role check ADDRESS`, run once per selected role before
   each launch or send. A failing
   role is reported as blocked with the check's JSON as `roleCheck`, and
   `status` names each failing role and its `problem`.
   `start --no-brief` skips the check. A role without a conversation has the
   state `unbound` in `status` instead of `blocked`.
8. The JSON reports use the shared vocabulary of app, role, session and
   delivery. Update readers of these keys:

   | Before                    | After                     |
   | ------------------------- | ------------------------- |
   | `slots`                   | `sessions`                |
   | each entry's `session`    | `tmuxSession`             |
   | `delivery.lanes`          | `delivery.apps`           |
   | action `resume-requested` | action `launch-requested` |

9. Claude frontends receive wakes through `coordination-kit wake channel`
   instead of `claude channel`, and the orientation follow-up names
   `msg peek ID` instead of `msg status ID`. Orientation is sent with
   `msg send --key`, so its ID is the message ID Coordination Kit assigns.
   Step 4 removes the old frontend configurations, so `start` writes them
   again.
10. `start` and `stop` print a JSON report (`sessions`, `runner` and
    `wakes`) instead of text lines, and usage errors exit 2 instead of 1.
    Delivery Kit no longer receives `DELIVERY_KIT_ROOT` or
    `COORDINATION_KIT_ROOT`.
11. `check` covers configuration only and the new `status` covers runtime.
    Move scripts that read sessions from `check` to `status`, which always
    exits 0. `status ADDRESS... --harness claude|codex` replaces
    `check --harness X --no-brief ADDRESS` for inspecting a handoff target.
    `check` reports `ok`, adds `coordination-kit check`, and requires a
    `sessions.windows` entry for each registered role. `check`, `status` and
    `brief` report `problems` instead of `issues`. `stop ADDRESS` exits only
    the selected sessions. Every report carries `schema: 1`, and the root
    defaults to `COORDINATION_KIT_ROOT` before the current directory. A
    missing `workspace-kit.json` or an unknown `ADDRESS` is a refusal: exit 3
    with one JSON line on stderr.

## Upgrade to 0.10.0

To upgrade from 0.9.x, follow the
[Workspace Kit 0.10.0 upgrade](https://github.com/andornaut/workspace-kit/blob/v0.10.0/docs/guides/upgrading.md#upgrade-to-0100)
with the 0.10.0 release during step 4, then upgrade to 0.11.0.

## Migrate existing tmux markers

If the workspace still uses legacy tmux markers, follow the
[Workspace Kit 0.9.0 migration procedure](https://github.com/andornaut/workspace-kit/blob/v0.9.0/docs/guides/upgrading.md#migrate-existing-tmux-markers)
with the 0.9.0 release during step 4. Verify the exact registered bindings with
`workspace-kit status --root DIR` before step 5.
