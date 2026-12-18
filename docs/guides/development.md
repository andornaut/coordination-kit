# Development

Work from the Workspace Kit source checkout with the Node.js version that
`.nvmrc` pins. A pre-commit hook runs `lint-staged`, which formats staged files
with Prettier and fixes staged scripts with ESLint.

## Checks

The `make` targets run in containers: ShellCheck in its pinned image, and the
rest in the Node image that `.nvmrc` names.

| Target            | Runs                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------- |
| `make check`      | `lint`, `test` and `build`. The default target.                                         |
| `make lint`       | The type check, Prettier, ESLint, Markdown lint and ShellCheck on the container scripts |
| `make shellcheck` | ShellCheck alone                                                                        |
| `make test`       | The unit tests                                                                          |
| `make build`      | Builds `dist/cli.js` and runs the package check                                         |

```sh
make check
```

## Package check

The package ships `LICENSE`, `README.md`, `dist/cli.js` and the docs that
`package.json` `files` lists, but not `docs/work/`. Add each new shipped doc to
`files`. The package check packs the build and fails when:

- the shipped files differ from that list;
- the package version differs from `VERSION`;
- `bin` is not `workspace-kit` pointing at `dist/cli.js`, or the licence is
  not MIT;
- the package exports modules or declares runtime dependencies;
- `dist/cli.js` is not executable, imports anything other than `node:`
  modules, or fails `--help` or `--version`;
- a packaged doc links by relative path to a file outside the package. Link to
  other repository files with their GitHub URL.

## Release asset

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

## CI

The CI workflow runs on pushes to `main` and `release-*` branches and on pull
requests, natively with the pinned Node version.

| Job       | Runs                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`    | The type check, Prettier, ESLint and Markdown lint, then ShellCheck with `make shellcheck`                                                                                            |
| `build`   | `npm run build`                                                                                                                                                                       |
| `test`    | The build and the unit tests                                                                                                                                                          |
| `package` | The build and the package check, then fills the cache volume and runs `npm run pack` for the exact commit. On `main`, retains the three files as `workspace-kit-release-SHA-ATTEMPT`. |

`build`, `test` and `package` run alongside `lint`, independent of its result,
unless a push or pull request changes only `docs/`. The AI attributions
workflow checks every push and pull request with
[`andornaut/ai-attributions`](https://github.com/andornaut/ai-attributions).

## Release

1. Set the new version in `VERSION`, `package.json` and `package-lock.json`.
   The package check and the release script refuse a `package.json` version
   that differs from `VERSION`.
2. Update the example pins in
   [Install and register the workspace](getting-started.md#install-and-register-the-workspace).
3. Push to `main` and wait for CI. The `package` job retains the release asset
   built from that commit.
4. After the CI and AI attributions workflows pass on that commit, download the
   retained artifact and verify it:

   ```sh
   gh run download RUN_ID -n workspace-kit-release-SHA-1 -D DIR
   cat DIR/SOURCE_COMMIT
   (cd DIR && sha256sum -c SHA256SUMS)
   ```

5. Tag the commit and publish the three files:

   ```sh
   git tag -a vVERSION -F NOTES SHA && git push origin vVERSION
   gh release create vVERSION --verify-tag --title "Workspace Kit VERSION" \
     --notes-file NOTES --latest \
     DIR/workspace-kit-VERSION.tgz DIR/SHA256SUMS DIR/SOURCE_COMMIT
   ```

   The install command downloads `workspace-kit-VERSION.tgz` from that release.
