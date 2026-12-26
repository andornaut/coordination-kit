# Development

## Set up

Work from the source checkout with the Node.js version that `.nvmrc` names:

```sh
npm ci --ignore-scripts && npm run prepare
```

`prepare` installs the pre-commit hook, which formats staged files with Prettier and fixes staged
scripts with ESLint. The `make` targets need only Docker.

## Conventions

Read the [summaries](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/README.md)
of the topic that you change, and update them with a rule that changes.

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

| Target                         | Runs                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `make check`                   | `lint`, `test` and `build`. The default target                                                          |
| `make lint`                    | The type check, Prettier, ESLint, Markdown lint, the docs check and ShellCheck on the container scripts |
| `make shellcheck`              | ShellCheck alone                                                                                        |
| `make test`                    | The unit tests                                                                                          |
| `make build`                   | Builds `dist/cli.js` and runs the [package check](#package-check)                                       |
| `make pack COMMIT=SHA OUT=DIR` | Builds the [release archive](#release-archive) of a commit into the new directory DIR                   |

The npm scripts name each step, and the targets run them. The docs check, `npm run lint:docs`, fails
when a doc in `docs/`, `docs/guides/`, `docs/reference/` or `docs/design/` is not in `files` of
`package.json`, or when a packaged doc links by relative path to a file that is not. Link to those
with their GitHub URL.

WORKAROUND: a root override keeps `markdownlint-cli2` on a patched `katex` for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), because
`micromark-extension-math` requires `katex` ^0.16.0. Remove it when the advisory no longer applies
without the override.

### Package check

The package ships `LICENSE`, `README.md`, `dist/cli.js`, the docs that `package.json` `files` lists,
the setup skill and, in the [release archive](#release-archive), `SOURCE_COMMIT`, but not
`docs/work/` or `docs/summaries/`. Add each new shipped doc to `files`.
`node scripts/package-check.ts [ARCHIVE]` inspects ARCHIVE, a release asset, or without it packs the
build. It fails when:

- the shipped files differ from that list, or `SOURCE_COMMIT` is missing from a
  release archive or present in any other archive;
- the package version differs from `VERSION`;
- `bin` is not `workspace-kit` pointing at `dist/cli.js`, or the licence is
  not MIT;
- the package exports modules or declares runtime dependencies;
- `dist/cli.js` is not executable, imports anything other than `node:`
  modules, or fails `--help` or `--version`;
- the [README](../../README.md#get-started), [getting started](getting-started.md#examples) or the
  [setup skill](../../skills/workspace-kit-setup/SKILL.md) does not name the archive of `VERSION`,
  or names another version's.

## CI

The CI workflow runs on pushes to `main` and `release-*` branches and on pull
requests. The `lint`, `build` and `test` jobs run the same `make` targets as local
checks, in the same containers and admission.

| Job       | Runs                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `lint`    | `make lint`                                                                                                  |
| `build`   | `make build`                                                                                                 |
| `test`    | `make test`                                                                                                  |
| `package` | `make pack` for the exact commit. On `main`, retains the three files as `workspace-kit-release-SHA-ATTEMPT`. |

`build`, `test` and `package` run alongside `lint`, independent of its result,
unless a push or pull request changes only `docs/`. The AI attributions
workflow checks every push and pull request with
[`andornaut/ai-attributions`](https://github.com/andornaut/ai-attributions).

## Source layout

`src/` is one folder. `src/testing/` holds the fixtures, and each test is next to its module.

| Modules                                                                                                           | Hold                                                                                |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `bin.ts`, `cli.ts`, `command-line.ts`                                                                             | The executable, the dispatch, and the one table of commands, options and help       |
| `init.ts`, `check.ts`, `status.ts`, `instruct.ts`, `start.ts`, `stop.ts`, `restart.ts`, `regroup.ts`, `rebind.ts` | One command each                                                                    |
| `report.ts`, `lifecycle-report.ts`, `problems.ts`, `refusal.ts`                                                   | What the commands print                                                             |
| `app-work.ts`                                                                                                     | The work of each app in `status`, from Git and the other kits                       |
| `coordination-cli.ts`, `delivery-runner.ts`                                                                       | The only code that knows the commands and output of the other kits, one module each |
| `installed-kits.ts`, `kit-process.ts`, `kit-upgrade.ts`                                                           | Finding, installing and upgrading the kits, and running their CLIs                  |
| `session-*.ts`, `startup-*.ts`, `owed-instructions.ts`                                                            | Planning, launching, observing, grouping and instructing a session                  |
| `claude-*.ts`, `codex-*.ts`, `pi-*.ts`, `pane-prompt.ts`, `trust.ts`                                              | What one harness needs. `*-start.ts` has what its start needs beyond the launch     |
| `workspace-settings.ts`, `workspace-lifecycle.ts`, `private-file.ts`, `prune.ts`                                  | Settings, the lifecycle lock and private state                                      |
| `tmux.ts`, `shell-quote.ts`, `values.ts`, `types.ts`                                                              | Helpers and shared types                                                            |

Source imports only Node.js builtins and its own modules, without import cycles, and never another
kit. ESLint enforces both.

## Release

1. Set the new version in `VERSION`, `package.json` and `package-lock.json`.
   The package check and the release build refuse a `package.json` version
   that differs from `VERSION`.
2. Update the Workspace Kit pin in the [README](../../README.md#get-started), in
   [Getting started](getting-started.md#examples) and in the
   [setup skill](../../skills/workspace-kit-setup/SKILL.md). The package check refuses any other
   pin.
3. Push to `main` and wait for CI. The `package` job retains the release archive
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

### Release archive

`make pack` builds from `git archive` of the exact commit in an offline container with the read-only
`workspace-kit-npm-check` cache volume, which it first fills from that commit's lockfile. The build
keeps the commit's source epoch and writes `workspace-kit-VERSION.tgz`, with the commit's
`SOURCE_COMMIT` and `SHA256SUMS`. The same container then runs the [package check](#package-check)
on the archive. Releases use the archive that CI built.
