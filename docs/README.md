# Workspace Kit documentation

Start with [Getting started](guides/getting-started.md) to assemble the kits
and run the first workspace checks.

- [Session operations](guides/session-operations.md) covers planning, startup,
  recovery, and stopping a workspace.
- [Planned downtime](guides/upgrading.md) covers package upgrades.
- [Workspace configuration](reference/workspace-configuration.md) covers
  session settings, delegated runner startup, and package compatibility.
- [Workspace Kit work records](work/README.md) link to the kit's work index.

Coordination Kit owns the [registry](https://github.com/andornaut/coordination-kit/blob/v20.0.0/docs/reference/registry.md)
and [work records](https://github.com/andornaut/coordination-kit/blob/v20.0.0/docs/reference/store.md#work-records).
Delivery Kit owns the [resident runner](https://github.com/andornaut/delivery-kit/blob/v15.0.0/docs/reference/runner.md).
Workspace Kit reads Coordination Kit state only through its CLI, as described
in [Coordination Kit interface](reference/workspace-configuration.md#coordination-kit-interface).

## Check the package

Run the checks from the Workspace Kit source checkout. `make check` runs the
type check, lint, tests and build in containers; `make lint`, `make test` and
`make build` run one stage.

```sh
make check
```

Build the release asset from an exact commit. The pack runs offline in a node
container as uid 19001 and installs dependencies from the read-only
`workspace-kit-npm-check` Docker volume (`WORKSPACE_KIT_NPM_VOLUME` names
another). It writes `workspace-kit-VERSION.tgz`, which ships the built
`dist/cli.js`, with `SOURCE_COMMIT` and `SHA256SUMS` to a new directory. A
missing volume or dependency fails without fallback.

Fill the volume from the lockfile first. The seed container reads a copy of
`package.json` and the lockfile in a scratch directory, so it works whatever
the checkout's permissions.

```sh
seed=$(mktemp -d)
cp package.json package-lock.json "$seed"
chmod a+rx "$seed" && chmod a+r "$seed"/*
docker run --rm --user 19001:19001 --env HOME=/tmp \
  --mount type=volume,src=workspace-kit-npm-check,dst=/var/tmp \
  --mount type=bind,src="$seed",dst=/source,readonly \
  "node:$(sed 's/^v//' .nvmrc)" sh -ec \
  'cp /source/package.json /source/package-lock.json /tmp && cd /tmp &&
    npm ci --ignore-scripts --no-audit --no-fund --cache /var/tmp/npm'
rm -r "$seed"
npm run pack -- COMMIT_SHA /absolute/new/directory
```

CI runs the same npm commands natively with the pinned Node version: `lint`
runs the type check, Prettier, ESLint and Markdown, then `build`, `test` and
`package` run unless a push or pull request changes only `docs/`. The
`package` job fills the cache volume, runs `npm run pack` for the exact commit
and, on `main`, retains the three files as
`workspace-kit-release-SHA-ATTEMPT`.
