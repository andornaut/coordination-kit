# Workspace Kit documentation

Start with [Getting started](guides/getting-started.md) to assemble the kits
and run the first workspace checks.

- [Session operations](guides/session-operations.md) covers planning, startup,
  recovery, and stopping a workspace.
- [Planned downtime](guides/upgrading.md) covers package upgrades.
- [Workspace configuration](reference/workspace-configuration.md) covers
  session settings, delegated runner startup, and package compatibility.
- [Workspace Kit work records](work/README.md) link to the kit's work index.

Coordination Kit owns the [registry](https://github.com/andornaut/coordination-kit/blob/v19.0.0/docs/reference/registry.md)
and [work records](https://github.com/andornaut/coordination-kit/blob/v19.0.0/docs/reference/store.md#work-records).
Delivery Kit owns the [resident runner](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/reference/runner.md).
Workspace Kit reads Coordination Kit state only through its CLI, as described
in [Coordination Kit interface](reference/workspace-configuration.md#coordination-kit-interface).

## Check the package

Run the checks from the Workspace Kit source checkout. `make check` runs the
type check, lint, tests and build in containers; `make lint`, `make test` and
`make build` run one stage.

```sh
make check
```

Build the release asset from an exact commit. The pack runs in a node
container and writes `workspace-kit-VERSION.tgz`, which ships the built
`dist/cli.js`, to a new directory.

```sh
npm run pack -- COMMIT_SHA /absolute/new/directory
```
