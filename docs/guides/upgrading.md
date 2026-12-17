# Upgrade Workspace Kit

## Upgrade during planned downtime

1. Record pins, bindings, pending decisions, holds, delivery controls, schedules,
   and cursors. For a shared adapter selector update, drain every runner using
   that selector before switching it. For an app-only update, drain that app's
   lane.
2. Park affected workspace writers. For each affected lane, use the installed
   Delivery Kit's `runner stop --app ID` from the workspace. Verify the resident
   exited, both locks are free, and admitted gates, CI watches, and reporting
   have drained. See the [Delivery Kit supervision reference](https://github.com/andornaut/delivery-kit/blob/v13.0.0/docs/reference/runner.md#supervision)
   and [upgrade guide](https://github.com/andornaut/delivery-kit/blob/v13.0.0/docs/guides/upgrading.md).
3. For selected state, use the matching offline reader and preserve historical
   verification and export access. Clear retired pins only during a qualified
   migration. Session, startup, and adapter commands refuse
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

## Migrate existing tmux markers

If the workspace still uses legacy tmux markers, follow the
[Workspace Kit 0.9.0 migration procedure](https://github.com/andornaut/workspace-kit/blob/v0.9.0/docs/guides/upgrading.md#migrate-existing-tmux-markers)
with the 0.9.0 release during step 4. Verify the exact registered bindings with
`workspace-kit check --root DIR` before step 5.
