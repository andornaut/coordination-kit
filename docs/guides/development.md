# Development

Work from the Workspace Kit source checkout with the Node.js version that
`.nvmrc` pins. A pre-commit hook runs `lint-staged`, which formats staged files
with Prettier and fixes staged scripts with ESLint.

## Conventions

Every Boolean that can be omitted defaults to false, so omitting it means
false: configuration keys, CLI options, environment settings, and in code
optional parameters, option-object keys and optional fields. Where true is
wanted, keep the name and pass or set `true` explicitly, name the other state
with a positive word (`manual` instead of `auto: true`) or use an enum; avoid
`no`, `disable`, `skip` and `without` prefixes and double negatives. Required
Booleans, computed values, state with no omission case and external schemas
are out of scope. Stored data keeps its names or ships with a migration.

## Checks

The `make` targets run in containers: ShellCheck in its pinned image, and the
rest in the Node image that `.nvmrc` names. Before each container starts,
`tests/container/admit` refuses with exit status 75 unless the one-minute load
is below twice the CPU count.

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

The package ships `LICENSE`, `README.md`, `dist/cli.js`, the docs that
`package.json` `files` lists and, in the [release asset](#release-asset),
`SOURCE_COMMIT`, but not `docs/work/`. Add each new shipped doc to
`files`. `node scripts/package-check.ts [ARCHIVE]` inspects ARCHIVE, a release
asset, or without it packs the build. It fails when:

- the shipped files differ from that list, or `SOURCE_COMMIT` is missing from a
  release asset or present in any other archive;
- the package version differs from `VERSION`;
- `bin` is not `workspace-kit` pointing at `dist/cli.js`, or the licence is
  not MIT;
- the package exports modules or declares runtime dependencies;
- `dist/cli.js` is not executable, imports anything other than `node:`
  modules, or fails `--help` or `--version`;
- a packaged doc links by relative path to a file outside the package. Link to
  other repository files with their GitHub URL;
- the [README](../../README.md#get-started) or
  [getting started](getting-started.md#install-and-register-the-workspace) does
  not name the archive of `VERSION`, or names another version's.

## Release asset

The CI `package` job builds the release from `git archive` of the exact
commit in an offline container with the pinned Node image and the read-only
`workspace-kit-npm-check` cache volume, which it fills from the lockfile
first; a missing dependency fails without fallback. The build keeps the
commit's source epoch and writes `workspace-kit-VERSION.tgz`, which ships the
built `dist/cli.js`, with the commit's `SOURCE_COMMIT` and `SHA256SUMS`. The
same container then runs the [package check](#package-check) on that archive.
No host command builds a release.

## CI

The CI workflow runs on pushes to `main` and `release-*` branches and on pull
requests. The `lint`, `build` and `test` jobs run the same `make` targets as local
checks, in the same containers and admission.

| Job       | Runs                                                                                                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`    | `make lint`                                                                                                                                                                                          |
| `build`   | `make build`                                                                                                                                                                                         |
| `test`    | `make test`                                                                                                                                                                                          |
| `package` | Fills the cache volume, builds the [release asset](#release-asset) for the exact commit and runs the package check on it. On `main`, retains the three files as `workspace-kit-release-SHA-ATTEMPT`. |

`build`, `test` and `package` run alongside `lint`, independent of its result,
unless a push or pull request changes only `docs/`. The AI attributions
workflow checks every push and pull request with
[`andornaut/ai-attributions`](https://github.com/andornaut/ai-attributions).

## Release

1. Set the new version in `VERSION`, `package.json` and `package-lock.json`.
   The package check and the release build refuse a `package.json` version
   that differs from `VERSION`.
2. Update the Workspace Kit pin in the [README](../../README.md#get-started) and in
   [Install and register the workspace](getting-started.md#install-and-register-the-workspace).
   The package check refuses any other pin.
3. Push to `main` and wait for CI. The `package` job retains the release asset
   built from that commit.
4. After the CI and AI attributions workflows pass on that commit, download the
   retained artifact and verify it:

   ```sh
   gh run download RUN_ID -n workspace-kit-release-SHA-ATTEMPT -D DIR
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
