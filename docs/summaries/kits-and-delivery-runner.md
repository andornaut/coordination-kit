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

- The commands of `src/launch/` act as the operator, not as the calling session (ck-0287).

### Delivery Kit

- Delivery is configured by a project's `delivery-kit.json`, by `launch.delivery.managed: true` or by a
  `launch.delivery.notify` address. Without any of them, the commands and the startup instructions leave
  delivery out (wk-0032).
- With configured delivery and no Delivery Kit, `check` without `PROJECT` reports `kit-missing` with the accepted versions, and
  `session start` reports a managed runner as blocked (wk-0032).
- `status` leaves out the process ID of the running runner. A `session start` that launches the runner verifies it
  by the startup receipt and its lock (wk-0003). A stop counts only with a receipt that says
  that the runner stopped, else the runner is `blocked` (`stopManagedRunner` in
  [`src/launch/delivery/deliveryRunner.ts`](../../src/launch/delivery/deliveryRunner.ts)).
- Only a `session start` without ADDRESS, `session stop --all` and `session restart --all` start or
  stop a managed runner ([delivery](../guides/delivery.md#who-does-what)).

### Wakes

- A wake server replaces itself after an install (wk-0018). `status` reports one that was not replaced as
  `wake-server-stale` once a wake to it was refused for that ([stale wake server](../reference/messages.md#stale-wake-server)).

## Limits

- A `check` without `PROJECT` reports an unsupported Delivery Kit version when delivery is configured,
  but calls to the runner do not enforce the range ([`src/launch/check.ts`](../../src/launch/check.ts),
  [`src/launch/delivery/installedKits.ts`](../../src/launch/delivery/installedKits.ts)).
