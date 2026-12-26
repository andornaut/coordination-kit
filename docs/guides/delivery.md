# Delivery

[Delivery Kit](https://github.com/andornaut/delivery-kit) is an optional add-on that checks, pushes and deploys the
default branch of a project, on a schedule or on request. One runner serves the workspace. Without it, land and push work
by the project's own procedure.

## Add it

1. Install a Delivery Kit release of major version 33 in the root, beside Coordination Kit, and give a project a
   `delivery-kit.json` in its checkout, as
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

| Command                                           | With a managed runner                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `session start` without an address or `--session` | Starts the runner when it does not run. A refusal is `runner-blocked`, and wakes wait.         |
| `session stop --all`                              | Stops the runner after the sessions, once every project is idle, for which it waits 15 minutes |
| `session restart --all`                           | Does both                                                                                      |
| Any other selection                               | Leaves the runner alone                                                                        |

`status` reports the runner and what is live, ships next and is scheduled for each project, whether the runner is managed or
not. Start and stop an unmanaged runner with `delivery-kit runner start` and `delivery-kit runner stop`.

A release changes together with Delivery Kit when the installed one does not accept it; see
[upgrade](operations.md#upgrade).
