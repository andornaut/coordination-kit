---
title: Kits and delivery runner
read-when: You change the calls to Delivery Kit, its supported versions or the delivery runner
---

## Current state

`src/launch/` runs the sessions (ck-0287). Delivery Kit is an optional add-on. The kit
runs the Delivery Kit CLI that is installed at the root and asks for JSON reports. When delivery is configured, it
reports the runner, and with `launch.delivery.managed` it also starts and stops it.
See [boundaries](../design/architecture.md#boundaries) and [delivery](../guides/delivery.md).

## Decisions

### Launch layer

- The commands of `src/launch/` act as the operator, not as the calling session (ck-0287), except that
  `session start` gives the work of `--task` and `--work` as the caller
  ([`src/launch/coordination.ts`](../../src/launch/coordination.ts)).

### Delivery Kit

- Delivery is configured by a project's `delivery-kit.json`, by `launch.delivery.managed: true` or by a
  `launch.delivery.notify` address. Without any of them, the commands and the startup instructions leave
  delivery out (wk-0032).
- With configured delivery and no Delivery Kit, `check` without `PROJECT` reports `kit-missing` with the accepted versions, and
  `session start` reports a managed runner as blocked (wk-0032).
- `status` leaves out the process ID of the running runner. `runner start` of Delivery Kit exits 0 only
  when the runner holds its lock with a current identity, so `session start` checks no more (ck-0336). A stop counts only
  with a report that says that the runner stopped, else the runner is `blocked` (`stopManagedRunner` in
  [`src/launch/delivery/deliveryRunner.ts`](../../src/launch/delivery/deliveryRunner.ts)).
- Only a `session start` without ADDRESS, `session stop --all` and `session restart --all` start or
  stop a managed runner ([delivery](../guides/delivery.md#who-does-what)).

## Limits

- A `check` without `PROJECT` reports an unsupported Delivery Kit version, also when delivery is not configured,
  but calls to the runner do not enforce the range ([`src/launch/check.ts`](../../src/launch/check.ts),
  [`src/launch/delivery/installedKits.ts`](../../src/launch/delivery/installedKits.ts)).
