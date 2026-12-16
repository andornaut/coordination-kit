# Workspace Kit documentation

Start with [Getting started](guides/getting-started.md) to assemble the kits
and run the first workspace checks.

- [Session operations](guides/session-operations.md) covers planning, startup,
  recovery, and stopping a workspace.
- [Planned downtime](guides/upgrading.md) covers package and adapter upgrades.
- [Workspace configuration](reference/workspace-configuration.md) covers
  session settings, delegated runner startup, and package compatibility.
- [Workspace Kit work records](work/README.md) link to the kit's work index.

Coordination Kit owns the [registry](https://github.com/andornaut/coordination-kit/blob/v18.0.0/docs/reference/registry.md)
and [work records](https://github.com/andornaut/coordination-kit/blob/v18.0.0/docs/reference/store.md#work-records).
Delivery Kit owns the [resident runner](https://github.com/andornaut/delivery-kit/blob/v13.0.0/docs/reference/runner.md).

## Check the package

Run both commands from the Workspace Kit source checkout.

```sh
make check
npm pack --ignore-scripts
```
