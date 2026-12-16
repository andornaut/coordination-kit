# Upgrade Workspace Kit

## Upgrade during planned downtime

1. Record pins, bindings, pending decisions, holds, delivery controls, schedules,
   and cursors. For a shared adapter selector update, drain every runner using
   that selector before switching it. For an app-only update, drain that app's
   lane.
2. Park affected workspace writers. For each affected lane, use the installed
   Delivery Kit's `runner stop --app ID` from the workspace. Verify the resident
   exited, both locks are free, and admitted gates, CI watches, and reporting
   have drained. See the [Delivery Kit supervision reference](https://github.com/andornaut/delivery-kit/blob/v12.2.0/docs/reference/runner.md#supervision)
   and [upgrade guide](https://github.com/andornaut/delivery-kit/blob/v12.2.0/docs/guides/upgrading.md).
3. For selected state, use the matching offline reader and preserve historical
   verification and export access. Clear retired pins only during a qualified
   migration. Session, startup, and adapter commands refuse
   `app-coordinator-admission.json`, `workspace-kit-admission.json`, and
   `delivery-kit-admission.json` under `.coordination-kit/`.
4. Apply the exact qualified package set and configuration. For App Coordinator
   upgrades, rename `app-coordinator.json` to `workspace-kit.json` and update
   CLI calls and imports. Verify versions and recorded state before restarting.
5. Resume the recorded bindings. Use `workspace-kit start` for managed lanes and
   the existing supervisor for external lanes. Verify runner identities,
   singleton locks, controls, and cursors. Verify the next scheduled receipt.
