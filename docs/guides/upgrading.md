# Upgrade Workspace Kit

## Upgrade during planned downtime

1. Record pins, bindings, pending decisions, holds, delivery controls, schedules,
   and cursors. For an app-only update, drain that app's lane.
2. Park affected workspace writers. For each affected lane, use the installed
   Delivery Kit's `stop ID` (`runner stop --app ID` before Delivery Kit 15) from
   the workspace. Verify the resident
   exited, both locks are free, and admitted gates, CI watches, and reporting
   have drained. See the [Delivery Kit supervision reference](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/reference/runner.md#supervision)
   and [upgrade guide](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/guides/upgrading.md).
3. For selected state, use the matching offline reader and preserve historical
   verification and export access. Clear retired pins only during a qualified
   migration. Session and startup commands refuse
   `app-coordinator-admission.json`, `workspace-kit-admission.json`, and
   `delivery-kit-admission.json` under `.coordination-kit/`.
4. Apply the exact qualified package set and configuration. Declare `apps` or a
   standalone `project` in `coordination-kit.json`. Rename `app-coordinator.json`
   to `workspace-kit.json`, replace uses of `sessions.roleAliases` with registered
   role keys, and key `sessions.windows` by those keys. If the
   configuration sets `appStateDir`, complete the kit owners' offline state
   migration before removing it. Verify versions and recorded state before
   restarting.
5. Resume the recorded bindings. Use `workspace-kit start` for managed lanes and
   the existing supervisor for external lanes. Verify runner identities,
   singleton locks, controls, and cursors. Verify the next scheduled receipt.

## Upgrade to the next release

The next release requires Coordination Kit 20 and, for delegated runners,
Delivery Kit 15. Apply these changes during step 4 of the planned downtime.

1. Install both kits before restarting. Workspace Kit reads roles, the state
   directory, pending questions and the wake pause only through the
   [Coordination Kit CLI](../reference/workspace-configuration.md#coordination-kit-interface).
   It no longer reads `.coordination-kit/registry.json` or
   `coordination-kit.json`, and imports no Coordination Kit modules.
2. Workspace Kit lists delivery lanes with `delivery-kit status`, without an
   app, from the Delivery Kit installed at the workspace root, which reads
   `delivery-workspace.json`. Keep that install for delegated runners. Runner
   commands use the Delivery Kit 15 forms `status APP`, `start APP` and
   `stop APP`. See
   [Delegated runner startup](../reference/workspace-configuration.md#delegated-runner-startup).
3. `start ADDRESS...` and `check ADDRESS...` select the lanes whose app is
   the `app` of a selected role. Workspace Kit no longer uses the registry's
   `operations.<app>.busOwner`.
4. Host integrations that call `startupBrief` or `sortWindows` from the
   `sessions` export pass the result of `readRoleList` instead of a registry,
   and `sortWindows` no longer takes a configuration argument. `controlSocket`
   takes that role list instead of an environment, and `workspaceLayout`
   derives the layout from it.
5. Update scripts for the new command line. Removed forms are usage errors:

   | Removed                           | Replacement                                       |
   | --------------------------------- | ------------------------------------------------- |
   | `--role ROLE` on any command      | Positional `ADDRESS`, for example `start ADDRESS` |
   | `resume --role ROLE`              | `start ADDRESS`                                   |
   | `resume --role ROLE --held --new` | `start ADDRESS --no-brief --new`                  |
   | `--held`                          | `--no-brief`                                      |

   `start --no-brief` starts no runners and leaves wakes paused. Host
   integrations replace `resumeRole` from the `start` export with
   `launchRole(ports, root, options, revision, role)`.

6. `check` runs `coordination-kit role check` and `delivery-kit check` and
   reports them as `roleCheck` and `delivery.check`. Workspace Kit no longer
   probes the Codex control socket: the report's `socket` object is now the
   path `codexControlSocket`, the `sessions` export no longer provides
   `socketAvailable`, and `brief --dispatch` and `start` no longer refuse
   when the socket does not answer. A role without a conversation has the state `unbound`
   instead of `blocked`.

## Upgrade to 0.10.0

Workspace Kit 0.10.0 requires Coordination Kit 19 and, for delegated runners,
Delivery Kit 14. Apply these changes during step 4 of the planned downtime.

1. Move each app's delivery routing roles into Coordination Kit `events`, as
   described in the
   [Coordination Kit upgrade guide](https://github.com/andornaut/coordination-kit/blob/v19.0.0/docs/guides/upgrading.md#move-routing-roles-into-events).
2. Add `delivery-workspace.json` with the existing app IDs, paths and bus
   location, as described in the
   [Delivery Kit 14.0 upgrade](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/guides/upgrading.md#upgrading-to-140).
3. Remove `delivery-adapter.json`. Workspace Kit no longer ships
   `scripts/delivery-adapter.mjs`, and Delivery Kit 14 never starts
   Coordination Kit.
4. Update host scripts for the Coordination Kit 19 commands:
   `harness ready --harness claude|codex`, `question cancel --approval`, and
   JSON-only `graph`.

`check` no longer reports `delivery.adapter`. `stop` and an unscoped `start`
manage every lane whose `delivery.startup` is `coordinator`, whatever its
registry bus owner.

## Migrate existing tmux markers

If the workspace still uses legacy tmux markers, follow the
[Workspace Kit 0.9.0 migration procedure](https://github.com/andornaut/workspace-kit/blob/v0.9.0/docs/guides/upgrading.md#migrate-existing-tmux-markers)
with the 0.9.0 release during step 4. Verify the exact registered bindings with
`workspace-kit check --root DIR` before step 5.
