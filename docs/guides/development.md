# Development and releases

## Developing

| Target               | Does                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `make`, `make check` | Complete verification: root and contract types, lint, build, unit tests, contracts and package inspection, then ShellCheck |
| `make lint`          | Root and contract types, Prettier, ESLint with the import rules, Markdown lint and the work-file check, then ShellCheck    |
| `make test`          | Build, unit tests and the complete native contract suite                                                                   |
| `make build`         | Build, then package inspection                                                                                             |

Every target runs in stock images: the Node version pinned in `.nvmrc` and
`koalaman/shellcheck:v0.12.0`. A supported Node version on the host creates a temporary working-tree
snapshot from tracked files and untracked files Git does not ignore. It includes staged and
unstaged edits and omits deleted files. Each container mounts that snapshot read-only and runs
as the host user with four CPUs, a fixed 4 GiB memory ceiling, a read-only root filesystem and
no capabilities. The Node container copies the snapshot into tmpfs, installs the root and
contract dependencies with `npm ci`, then runs the native npm checks. ShellCheck reads the
snapshot directly with no network.

Native npm commands run directly wherever they are invoked. Local prerequisites are the pinned
Node version, root and contract dependencies, and ShellCheck 0.11.0. Install dependencies with
`npm ci` and `npm --prefix tests/contract ci`.

WORKAROUND: a root override keeps `markdownlint-cli2` on a patched `katex` for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), because
`micromark-extension-math` 3.1.0 requires `katex` ^0.16.0. Remove it when upstream resolves a
patched `katex` without the override.

| Command                 | Checks                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `npm run verify`        | Root and contract types, lint, wrapper syntax, build, unit tests, full contracts and package inspection.           |
| `npm run check`         | Root and contract types.                                                                                           |
| `npm run lint`          | Prettier, ESLint with the import rules, Markdown, packaged docs, work files and ShellCheck with `-x -P SCRIPTDIR`. |
| `npm run build`         | Build the CLI and public build API bundles and declarations.                                                       |
| `npm test`              | Unit tests, using at most four workers by default; build first.                                                    |
| `npm run contract`      | Build, contract types and the complete native contract suite.                                                      |
| `npm run package:check` | Inspect the extracted CLI, skill installer, build API subpaths and strict NodeNext declarations.                   |

Explicit source or contract paths passed to `npm run verify --` select the corresponding suite;
unscoped filters apply to both. Standalone `npm run contract -- --lock` regenerates the contract
lockfile with native npm. Ordinary Git commits run serial local lint-staged, with direct Prettier
and ESLint fixes that preserve Git's staged/unstaged workflow.

CI runs the same native npm commands directly on the runner with the pinned Node version and the
pinned ShellCheck step. Its `lint` job (types, Prettier, ESLint with the import rules, Markdown lint, the packaged-docs
check, the work-file check and ShellCheck) runs for every push and pull request. The `build`,
`test`, `contract` and `package` jobs run only when a path outside `docs/` changed, and otherwise
report as skipped. A forced push, a new branch or a base the clone does not have runs every job.

The packaged-docs check (`npm run lint:docs`) verifies the `package.json` `files` list. Each Markdown
file at the docs root and in `docs/guides/`, `docs/reference/` and `docs/design/` must be listed
or excluded with a `!` entry. Packaged docs use relative links for files in the package and repository
URLs for work history under `docs/work/`.

Package inspection always reports `immutableCommitClaim: false`. Snapshot metadata retains
`CHECK_REVISION`, `CHECK_SOURCE_SHA256` and `CHECK_SOURCE_DIRTY` when supplied; native inspection
without that metadata invents no commit or source hash. Inspection prints one JSON receipt
with the archive digest and check results, and removes the temporary archive and fixtures on
exit. Cite the exact CI run and its digest for inspection evidence. Use the published archive and
its checksums when a consumer needs the verified release bytes.

The thin wrappers `scripts/check.sh`, `scripts/pack.sh` and `tests/contract/run.sh` invoke
native Node helpers. The separately invoked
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

| Layer | Directory                     | Holds                                                                                                                          |
| ----- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1     | `core/`                       | Identifiers, the persisted JSON form, validation, durable files, locks, the layout, Git reads, the clock, the command contract |
| 2     | `registry/`                   | Registry schema, guarded updates, resolution and harness selection                                                             |
| 3     | `workfiles/`                  | The work-file convention: front matter, decision lines, `work check` and `work report`                                         |
| 4     | `adapters/`                   | Claude and Codex transports and collectors, the review route, decision markers and endpoint selection                          |
| 5     | `store/`                      | The event store, its projections and file authority, the records over it, wakes and the store services                         |
| 6     | `review/`, `status/`, `work/` | The scheduled review, `status`, the work verbs, the decision graph and the approval-ledger import                              |
| 7     | `commands/`                   | Each command's options, parsing and output                                                                                     |
| 8     | `src/*.ts`                    | `bin.ts`, `cli.ts` and the public build barrels `store.ts`, `review.ts` and `shared.ts`                                        |

Only `bin.ts`, `cli.ts` and `commands/` read the process environment, the wall clock and the
host name; the layers below take them as explicit leading parameters or context fields.

`registry/index.ts` is the `build/registry` barrel. Within `store/`, `types.ts`, `eventCodec.ts`
and the projections in `projections/` sit below `db.ts`, so every record module can take a `Store`.
The store opens through `context.ts`. Its record families live under `messages/`, `decisions/`,
`sessions/`, `projects/`, and `work-records/`. `files/` owns file-backed authority, including
`files/compaction/`, and `maintenance/` holds store rebuild and retirement.

`core/configuration/` owns the workspace layout and config schemas, `core/files/` owns durable
I/O and locks, `core/encoding/` owns compatibility formats, and `core/cli/` owns the command and
runner contracts. Within `commands/`, `harness/`, `project/`, and `store/` group related handlers.
`args.ts` and `spec.ts` provide the shared parser and command forms.

## Compatibility and releases

`VERSION` and `package.json` carry the version, and `pack` refuses a mismatch. The CLI, the build
API subpaths, workspace configuration, registry and route schemas, and on-disk formats follow
semver. An incompatible change needs a major version.

A release is three files from `pack`:

- `coordination-kit-VERSION.tgz`, the npm package (`dist/`, `README.md`, the topic docs and `docs/design/`, `skills/`, `LICENSE`, `SOURCE_COMMIT`; not `docs/work/`);
- `SOURCE_COMMIT`, the exact commit it was built from, also inside the archive;
- `SHA256SUMS`, covering the archive and `SOURCE_COMMIT`.

The release owner pushes the release commit to `main`, verifies every required CI workflow
succeeded for that exact commit, then tags `vVERSION` there and attaches the `pack` output. A
published tag is never moved.
