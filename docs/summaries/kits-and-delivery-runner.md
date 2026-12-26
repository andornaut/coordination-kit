---
title: Kits and delivery runner
read-when: You change how sessions reach the store, the calls to Delivery Kit, its supported versions, wake pauses or the delivery runner
updated: 2026-12-26
---

## Current state

Coordination Kit has what was Workspace Kit in `src/launch/` (ck-0287). Delivery Kit is an optional add-on. The kit
runs the Delivery Kit CLI that is installed at the root and asks for JSON reports. When delivery is configured, it
reports the runner, and with `launch.delivery.managed` it also starts and stops it.
See [boundaries](../design/architecture.md#boundaries) and [delivery](../guides/delivery.md).

## Decisions

### Launch layer

- `src/launch/` is used only through its entry module, and gets joins, messages, wakes and work through one typed
  interface that the commands supply. ESLint enforces both ([source layers](../design/architecture.md#source-layers)).
- Its commands act as the operator, not as the calling session (ck-0287).

### Delivery Kit

- Delivery is configured by a project's `delivery-kit.json`, by `launch.delivery.managed: true` or by a
  `launch.delivery.notify` address. Without any of them, the commands and the startup instructions leave
  delivery out (wk-0032).
- With configured delivery and no Delivery Kit, `check` reports `kit-missing` with the files that
  configure it, and a managed runner is reported as blocked (wk-0032).
- `status` leaves out the identity of the running runner. A `session start` that launches the runner verifies it
  by the startup receipt and its lock (wk-0003). A stop counts only with a receipt that says
  that the runner stopped, else the runner is `blocked` (`stopManagedRunner` in
  [`src/launch/delivery/deliveryRunner.ts`](../../src/launch/delivery/deliveryRunner.ts)).
- Only a `session start` without ADDRESS or `--session`, `session stop --all` and `session restart --all` start or
  stop a managed runner ([delivery](../guides/delivery.md#who-does-what)).
- The runner gets no SSH agent from the caller, so its pushes use the SSH configuration of the repository
  ([boundaries](../design/architecture.md#boundaries)).

### Wakes

- `session stop --all` pauses the wakes, and the next `session start` that verifies every selected session, and the
  runner when it manages it, resumes them ([wakes](../design/architecture.md#wakes)).
- A wake server replaces itself after an install (wk-0018). `status` reports one that was not replaced as
  `wake-server-stale` ([stale wake server](../reference/messages.md#stale-wake-server)).

## Limits

- `check` reports an unsupported Delivery Kit version, also without configured delivery (wk-0032), but
  calls to the runner do not enforce the range (`deliveryCli` in
  [`src/launch/delivery/installedKits.ts`](../../src/launch/delivery/installedKits.ts)).
