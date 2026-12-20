# Development and releases

## Developing

| Target               | Does                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `make`, `make check` | Complete verification: types, lint, build, unit and contract tests and package inspection |
| `make lint`          | Types, Prettier, ESLint, Markdown lint, packaged docs and ShellCheck                      |
| `make test`          | Build, then unit and contract tests                                                       |
| `make build`         | Build, then package inspection                                                            |

Each target first runs `tests/container/admit`, which exits 75 unless the one-minute load is below
twice the CPU count. All targets use the Node image pinned by `.nvmrc`. A supported Node version on
the host creates a temporary working-tree snapshot from tracked files and untracked files Git does
not ignore. It includes staged and unstaged edits and omits deleted files. The container mounts that
snapshot read-only and runs as the host user with four CPUs, a fixed 4 GiB memory ceiling, a
read-only root filesystem and no capabilities. It copies the snapshot into tmpfs, installs the
dependencies with `npm ci`, then runs the npm scripts below. The lint and check targets also
run ShellCheck on the admission script from the same read-only snapshot.
`npm run verify` runs `make check`.

WORKAROUND: a root override keeps `markdownlint-cli2` on a patched `katex` for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), because
`micromark-extension-math` 3.1.0 requires `katex` ^0.16.0. Remove it when upstream resolves a
patched `katex` without the override.

The npm scripts name each check step. The Make targets run them, locally and in CI, so the steps
are listed once, in `package.json`:

| Script                  | Checks                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `npm run check`         | Types of the source, scripts and tests.                                               |
| `npm run lint`          | Prettier, ESLint with the import rules, Markdown and packaged docs.                   |
| `npm run build`         | Build the CLI bundle.                                                                 |
| `npm test`              | Unit and contract tests, using at most four workers; build first.                     |
| `npm run package:check` | Inspect the extracted CLI, skill sync on `role join` and the metadata-only `exports`. |

The `contract` Vitest project runs the black-box cases in `tests/contract/` against the built
`dist/cli.js`; it refuses to start without one. Ordinary Git commits run
serial local lint-staged, with direct Prettier and ESLint fixes that preserve Git's
staged/unstaged workflow.

CI runs `make lint`, `make build` and `make test` in separate jobs for pull requests and pushes to
`main`, each in the same admitted check container as a local run; the runner's pinned Node only
creates the source snapshot. A separate `package` job builds the release archive on the runner. CI
skips `build`, `test` and `package` only when it can confirm a nonempty diff confined to `docs/`
against an ancestor base. Forced pushes and new branches run every job.

The packaged-docs check (`npm run lint:docs`) verifies the `package.json` `files` list. Each Markdown
file at the docs root and in `docs/guides/`, `docs/reference/` and `docs/design/` must be listed
or excluded with a `!` entry. Packaged docs use relative links for files in the package and repository
URLs for files it omits, such as work history under `docs/work/`.

Package inspection always reports `immutableCommitClaim: false`. Snapshot metadata retains
`CHECK_REVISION`, `CHECK_SOURCE_SHA256` and `CHECK_SOURCE_DIRTY` when supplied; native inspection
without that metadata invents no commit or source hash. Inspection prints one JSON receipt
with the package and CLI versions and the archive digest, and removes the temporary archive and
fixtures on exit. Cite the exact CI run and its digest for inspection evidence. Use the published
archive and its checksums when a consumer needs the verified release bytes.

The separately invoked
`npm run pack -- EXACT_COMMIT_SHA /new/absolute/directory` is the explicit host
release-controller exception: it archives the requested commit and starts its own offline release
container with four CPUs, a 4 GiB memory ceiling, the pinned Node image and the read-only
`coordination-kit-npm-check` cache volume
(`COORDINATION_KIT_NPM_VOLUME` names another); a missing volume or dependency fails without
fallback. The controller retains the source epoch and copies the exact revision's `SOURCE_COMMIT`
and `SHA256SUMS` out with the archive. CI fills the cache volume from the lockfile, then invokes
this controller after the checks.

A local release fills the volume the same way before `npm run pack`, after any lockfile change.
The container user reads the group-readable manifests through the host group:

```sh
docker run --rm --cpus 4 --memory 4g --user 19001:19001 \
  --group-add "$(stat -c %g package.json)" --env HOME=/tmp \
  --mount type=volume,src=coordination-kit-npm-check,dst=/var/tmp \
  --mount type=bind,src="$PWD/package.json",dst=/source/package.json,readonly \
  --mount type=bind,src="$PWD/package-lock.json",dst=/source/package-lock.json,readonly \
  "node:$(sed 's/^v//' .nvmrc)" sh -ec \
  'cp /source/package.json /source/package-lock.json /tmp && cd /tmp && npm ci --ignore-scripts --no-audit --no-fund --cache /var/tmp/npm'
```

## Source layout

`src/` is layered, lowest first. A module imports only from its own layer or a lower one, type-only
imports and re-exports included; tests are exempt. ESLint enforces the order with one
`no-restricted-imports` boundary per layer folder and fails on a `src/` folder that is in no layer.
`import-x/no-cycle` rejects runtime import cycles across `src/`, `scripts/` and `tests/`, including
cycles that cross those directories. Type-only imports are erased at build time, so they may form
a cycle within one layer. An import whose specifiers are all inline types still loads its module,
so `@typescript-eslint/no-import-type-side-effects` requires it as `import type`.

| Layer | Directory          | Holds                                                                                                                          |
| ----- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1     | `core/`            | Identifiers, the persisted JSON form, validation, durable files, locks, the layout, Git reads, the clock, the command contract |
| 2     | `registry/`        | Registry schema, guarded updates, resolution and the harness switch a handoff applies                                          |
| 3     | `workfiles/`       | The work-file convention: front matter, decision lines, and the work-file and documentation checks behind `check`              |
| 4     | `adapters/`        | Claude, Codex and forge transports, harness session lineage and endpoint selection                                             |
| 5     | `store/`           | The event store, its projections and file authority, the records over it, wakes and the store services                         |
| 6     | `status/`, `work/` | `status`, apps and work references, the work verbs and Git work sync                                                           |
| 7     | `commands/`        | Each command's options, parsing and output                                                                                     |
| 8     | `src/*.ts`         | `bin.ts` and `cli.ts`                                                                                                          |

Only `bin.ts`, `cli.ts` and `commands/` read the process environment, the wall clock and the
host name; the layers below take them as explicit leading parameters or context fields.

Within `store/`, `types.ts`, `eventCodec.ts` and the projections in `projections/` sit below
`db.ts`, so every record module can take a `Store`. The store opens through `context.ts`. Its
record families live under `messages/`, `decisions/`, `sessions/` and `work-records/`.
`files/journal.ts` owns the journal on disk, and `maintenance/` holds store rebuild and prune.

`core/address.ts` owns slugs and addresses, `core/configuration/` owns the layout and the
`coordination-kit.json` schema, `core/files/` owns durable
I/O and locks, and `core/cli/` owns the command contract. Within `commands/`, `harness/` holds the
wake channel, `project/` holds `init`, and `store/` groups the message, question, hold, session
and store handlers.
`args.ts` and `spec.ts` provide the shared parser and command forms.

## Compatibility and releases

`VERSION` and `package.json` carry the version, and `pack` refuses a mismatch. The CLI and its
JSON output, `coordination-kit.json`, the registry schema and on-disk formats follow semver. The
package exports only `./package.json`; other kits run `dist/cli.js`. An incompatible change needs a major version.

A release is three files from `pack`:

- `coordination-kit-VERSION.tgz`, the npm package (`dist/`, `README.md`, the docs `package.json` `files` lists, `skills/`, `LICENSE`, `SOURCE_COMMIT`; not `docs/work/` or `docs/design/simplification.md`);
- `SOURCE_COMMIT`, the exact commit it was built from, also inside the archive;
- `SHA256SUMS`, covering the archive and `SOURCE_COMMIT`.

The release owner pushes the release commit to `main`, verifies every required CI workflow
succeeded for that exact commit, then tags `vVERSION` there and attaches the `pack` output. A
published tag is never moved.
