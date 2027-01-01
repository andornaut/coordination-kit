# Delivery

With [Delivery Kit](https://github.com/andornaut/delivery-kit), agents merge finished work locally and leave pushes
to the workspace runner. Without it, follow the project's own procedure for merging and pushing.

## What ships together

When a scheduled delivery starts, the runner takes the latest local commit on the branch the project delivers.
If three fixes have merged since the last push, they can ship together. A fourth fix merged while the checks
run waits for the next delivery. You can also request a delivery between scheduled runs.

A successful push doesn't tell you whether a fix is live. Give your agent the project ID and commit from the
work item. Ask it to [check that commit](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/operations.md#see-whether-a-commit-has-shipped)
for the CI result of the push that included it. A later push can provide the first recorded deployment of the fix.
If the runner no longer has a record, the outcome may be unknown.

## Add it

1. Install a Delivery Kit release that this kit [accepts](../design/architecture.md#boundaries) in the root, beside
   Coordination Kit, and give a project a `delivery-kit.json` in its checkout, as
   [its guide](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md) describes. Project
   checkouts need no install.
2. To have the runner started and stopped with the sessions, set this in `coordination-kit.json`
   ([`launch`](../reference/configuration.md#launch)):

   ```json
   { "launch": { "delivery": { "managed": true, "notify": ["my-project/review"] } } }
   ```

   `notify` lists addresses that also get the runner's reports. The default role of each project always gets its own.

3. Run `coordination-kit check`, which runs Delivery Kit's check too, and then `coordination-kit session start`.

Delivery counts as configured when `managed` or `notify` is set or a project has a `delivery-kit.json`. Otherwise no command
calls or names Delivery Kit.

## Who does what

| Command                            | With a managed runner                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session start` without an address | Starts the runner when it does not run. A refusal is `runner-blocked`, and wakes wait. When the running one has other `notify` addresses, the warning `notify-different` says how to change them. |
| `session stop --all`               | Stops the runner after the sessions, once every project is idle, for which it waits 15 minutes                                                                                                    |
| `session restart --all`            | Does both                                                                                                                                                                                         |
| Any other selection                | Leaves the runner alone                                                                                                                                                                           |

`status` reports the runner, pending changes and scheduled deliveries for managed and unmanaged runners.
The `live` version comes from the last recorded deployment or, without one, the newest tag on the default
branch. It is not a check of the running service.

Start and stop an unmanaged runner with `delivery-kit runner start` and `delivery-kit runner stop`.

If the installed Delivery Kit doesn't support the new Coordination Kit release,
[upgrade both kits together](operations.md#upgrade).
