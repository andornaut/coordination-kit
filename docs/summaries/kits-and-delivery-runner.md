---
title: Kits and delivery runner
read-when: You change the calls to the other kits, their supported versions, wake pauses or the delivery runner
updated: 2026-12-24
---

## Current state

Coordination Kit is the lowest layer and Workspace Kit runs on it. Delivery Kit is an optional add-on.
Workspace Kit runs the CLIs that are installed at the workspace root and asks for JSON reports. When
delivery is configured, it reports the runner, and with `delivery.managed` it also starts and stops it.
See [ownership](../design/architecture.md#ownership) and
[runner lifecycle](../design/architecture.md#runner-lifecycle).

## Decisions

### Coordination Kit

- Workspace Kit needs a lowest version of Coordination Kit and its interface number ([compatibility](../design/architecture.md#compatibility)), and
  sets no highest version, so that a new major version with the same interface needs no Workspace Kit
  release (wk-0026).
- A Coordination Kit with another interface is reported by `check`, and no command runs it (wk-0026).
- Workspace Kit imports no module of another kit and reads none of Coordination Kit's state files. Calls
  carry no session ID of the caller, so that they act for the workspace
  ([Coordination Kit interface](../design/architecture.md#coordination-kit-interface)).
- The `status` report of Coordination Kit is read also when it exits non-zero (wk-0030).

### Delivery Kit

- Delivery is configured by an app's `delivery-kit.json`, by `delivery.managed: true` or by a
  `delivery.notify` address. Without any of them, the commands and the startup instructions leave
  delivery out (wk-0032).
- With configured delivery and no Delivery Kit, `check` reports `kit-missing` with the files that
  configure it, and a managed runner is reported as blocked (wk-0032).
- `status` leaves out the identity of the running runner. A `start` that launches the runner verifies it
  by the startup receipt and both of its locks (wk-0003). A stop counts only with a receipt that says
  that the locks are free, else the runner is `blocked` (`stopManagedRunner` in
  [`src/delivery-runner.ts`](../../src/delivery-runner.ts)).
- Only a `start` without ADDRESS or `--session`, `stop --all` and `restart --all` start or stop a managed
  runner ([runner lifecycle](../design/architecture.md#runner-lifecycle)).
- The runner gets no SSH agent from the caller, so its pushes use the SSH configuration of the repository
  ([runner lifecycle](../design/architecture.md#runner-lifecycle)).

### Wakes

- `stop --all` pauses the wakes, and the next `start` that verifies every selected session, and the
  runner when it manages it, resumes them ([wakes](../design/architecture.md#wakes)).
- Wakes and the replacement of a wake server after an install belong to Coordination Kit (wk-0018).
  Workspace Kit reports a server that was not replaced as `wake-server-stale`
  ([stale wake servers](../design/architecture.md#stale-wake-servers)).

## Limits

- `check` reports an unsupported Delivery Kit version, also without configured delivery (wk-0032), and
  `init` refuses it, but calls to the runner do not enforce the range (`deliveryCli` in
  [`src/installed-kits.ts`](../../src/installed-kits.ts)).
