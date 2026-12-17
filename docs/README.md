# Workspace Kit documentation

Start with [Getting started](guides/getting-started.md) to assemble the kits
and run the first workspace checks.

- [Session operations](guides/session-operations.md) covers planning, startup,
  recovery, and stopping a workspace.
- [Planned downtime](guides/upgrading.md) covers package upgrades.
- [Workspace configuration](reference/workspace-configuration.md) covers
  session settings, delegated runner startup, and package compatibility.
- [Work tracking](design/work-tracking.md#work-items) lists the kit's work
  records.

Coordination Kit owns the [registry](https://github.com/andornaut/coordination-kit/blob/v20.0.0/docs/reference/registry.md)
and [work records](https://github.com/andornaut/coordination-kit/blob/v20.0.0/docs/reference/store.md#work-records).
Delivery Kit owns the [resident runner](https://github.com/andornaut/delivery-kit/blob/v16.0.0/docs/reference/runner.md).
Workspace Kit reads Coordination Kit state only through its CLI, as described
in [Coordination Kit interface](reference/workspace-configuration.md#coordination-kit-interface).

## Check the package

Run the checks from the Workspace Kit source checkout. `make check` runs every
stage in containers, and `make lint`, `make test` and `make build` run one
stage. `lint` runs the type check, Prettier, ESLint, Markdown lint and
ShellCheck on the container scripts, and `make shellcheck` runs ShellCheck
alone. `build` builds `dist/cli.js` and runs the package check. The package
ships `LICENSE`, `README.md`, `dist/cli.js` and the docs that `package.json`
`files` lists, but not `docs/work/`. The package check fails when a packaged doc links
by relative path to a file outside the package.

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

CI runs the checks natively with the pinned Node version. The `lint` job runs
the type check, Prettier, ESLint and Markdown lint, then ShellCheck with
`make shellcheck`. The `build`,
`test` and `package` jobs run alongside it, independent of its result, unless a
push or pull request changes only `docs/`. The `package` job fills the cache
volume, runs `npm run pack` for the exact commit and, on `main`, retains the
three files as `workspace-kit-release-SHA-ATTEMPT`.
