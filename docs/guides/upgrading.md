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

During step 4, complete any offline registry conversion first. Keep native IDs,
harnesses, and configured window names stable. Keep older session launchers and
registry writers parked until the migration completes. From the same tmux server
that hosts the workspace, run `workspace-kit migrate-session-markers --root DIR`
with the new package. For each renamed stored role, pass
`--rename-role OLD=NEW` in both the preview and the apply command.

Review the preview, then repeat with `--apply`. Apply writes the verified pane
options to the canonical keys, reads them back, and removes the old options.
The pane, process, conversation ID, and prompt stay in place.

Unmarked panes are skipped. Preserve ambiguous panes and resolve any reported
blockers through their owners before resuming their slots. Verify the exact
registered bindings with `workspace-kit check --root DIR` before step 5.
