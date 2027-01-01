# Development

## Set up

Clone the repository with Node 26.15.1 or later, Git and Docker, then install the dependencies and
the Git hooks. Node 26.15.1 or later is required for development and the packaged CLI:

```sh
npm ci --ignore-scripts && npm run prepare
```

Ordinary Git commits then run serial lint-staged, with direct Prettier and ESLint fixes that
preserve Git's staged/unstaged workflow.

## Checks

| Target               | Does                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `make`, `make check` | Complete verification: types, lint, build, unit and contract tests and package inspection |
| `make lint`          | Types, Prettier, ESLint, Markdown lint, packaged docs and ShellCheck                      |
| `make shellcheck`    | ShellCheck on `tests/container/admit`, `tests/container/check` and `tests/container/pack` |
| `make test`          | Build, then unit and contract tests                                                       |
| `make build`         | Build, then package inspection                                                            |
| `make pack`          | The release archive of one commit; see [release](#release)                                |

Except for `pack`, each target first runs `tests/container/admit`, which exits 75 unless the one-minute load is
below twice the CPU count. The `check`, `lint`, `shellcheck`, `test` and `build` targets use a temporary
working-tree snapshot from tracked files and untracked files Git does not ignore, created by a supported Node
version on the host; they refuse outside a Git checkout. The snapshot includes staged and unstaged edits and omits
deleted files. Node steps use the image pinned by `.nvmrc`, while ShellCheck steps use `SHELLCHECK_IMAGE`. These
containers mount the snapshot read-only and run as the host user with four CPUs, a fixed 4 GiB memory ceiling, a
read-only root filesystem and no capabilities. Node steps copy the snapshot into tmpfs, then
`tests/container/check` installs the dependencies with `npm ci` and runs the npm scripts below; ShellCheck steps read
the snapshot directly. The lint and check targets also run ShellCheck on the container scripts from the same read-only
snapshot. `pack` instead builds the exact-commit archive described under [release](#release). `npm run verify` runs
`make check`.

WORKAROUND: a root override keeps `@earendil-works/pi-roam`, a development dependency, on a patched `ws` for
[GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w) and
[GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525): version 1.12.0 pins `ws` 8.23.2. Remove it when
Pi Roam uses 8.23.4 or later.

WORKAROUND: a root override keeps `markdownlint-cli2` on a patched `katex` for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), because
`micromark-extension-math` 3.1.0 requires `katex` ^0.16.0. Remove it when upstream resolves a
patched `katex` without the override.

The npm scripts name each check step. The Make targets run them, locally and in CI, so the steps
are listed once, in `package.json`:

| Script                  | Checks                                                              |
| ----------------------- | ------------------------------------------------------------------- |
| `npm run check`         | Types of the source, scripts, tests and packaged extensions.        |
| `npm run lint`          | Prettier, ESLint with the import rules, Markdown and packaged docs. |
| `npm run build`         | Build the CLI bundle.                                               |
| `npm test`              | Unit and contract tests, using at most four workers.                |
| `npm run package:check` | Inspect the extracted CLI and the metadata-only `exports`.          |

The `contract` Vitest project runs black-box cases in `tests/contract/` against the built `dist/cli.js` and
focused Pi Roam source-module cases with external peers stubbed. The black-box CLI adapter refuses to load without
a build.

The packaged-docs check (`npm run lint:docs`) verifies the `package.json` `files` list. Each Markdown
file at the docs root and in `docs/guides/`, `docs/reference/` and `docs/design/` must be listed
or excluded with a `!` entry. Packaged docs use relative links for files in the package and repository
URLs for files it omits, such as work history under `docs/work/`.

Package inspection always reports `immutableCommitClaim: false` and names no commit or source
hash. Inspection prints one JSON receipt
with the package and CLI versions and the archive digest, and removes the temporary archive and
fixtures on exit. Cite the exact CI run and its digest for inspection evidence. Use the published
archive and its checksums when a consumer needs the verified release bytes.

## CI

CI runs `make lint`, `make build` and `make test` in separate jobs for pull requests and pushes to
`main`, each in the same admitted check container as a local run; the runner's pinned Node only
creates the source snapshot. A separate `package` job builds the release archive with `make pack`,
in a container and without Node on the runner. CI
skips `build`, `test` and `package` only when it can confirm a nonempty diff confined to `docs/`
against an ancestor base. Forced pushes and new branches run every job.

## Source layout

`src/` is layered, lowest first. A module imports only from its own layer or a lower one, type-only
imports and re-exports included; tests are exempt. ESLint enforces the order with one
`no-restricted-imports` boundary per layer folder and fails on a `src/` folder that is in no layer.
`import-x/no-cycle` rejects runtime import cycles across `src/`, `scripts/`, `tests/`, `extensions/*.ts` and
`extensions/pi-roam/**/*`, including cycles that cross those path groups. Type-only imports are erased at build
time, so they may form a cycle within one layer. An import whose specifiers are all inline types still loads its
module, so `@typescript-eslint/no-import-type-side-effects` requires it as `import type`.

| Layer | Directory          | Holds                                                                                                                          |
| ----- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1     | `core/`            | Identifiers, the persisted JSON form, validation, durable files, locks, the layout, Git reads, the clock, the command contract |
| 2     | `service/`         | The [wake service](../reference/service.md), which imports only `core/` and its protocol in `extensions/pi-roam/service.ts`    |
| 2     | `registry/`        | Registry schema, locked updates, resolution and lineage                                                                        |
| 3     | `workfiles/`       | The work-file convention: front matter, decision lines, and the work-file checks behind `check`                                |
| 4     | `adapters/`        | Claude, Codex and forge transports, harness session lineage and endpoint selection                                             |
| 5     | `launch/`          | tmux panes and processes, launching and stopping, trust, startup instructions, groups, the delivery runner, `launch/index.ts`  |
| 6     | `store/`           | The event store, its projections and file authority, the records over it, wakes and the store services                         |
| 7     | `status/`, `work/` | `status`, projects and work references, the work verbs and Git work sync                                                       |
| 8     | `commands/`        | Each command's options, parsing and output                                                                                     |
| 9     | `src/*.ts`         | `bin.ts` and `cli.ts`, and `connect.ts`, the connector of a Claude session                                                     |

`launch/` has a narrower place than its layer: only `commands/` imports it, and only `launch/index.ts`, and it imports
neither `workfiles/` nor, through a type, anything above it. It gets joins, messages, wakes and work through the
`Coordination` interface of `launch/coordination.ts`, whose implementation is in `commands/launch/`.

Only `commands/` reads the host name. The process environment is read in `src/*.ts`, `commands/`, `launch/`,
`core/configuration/userConfig.ts`, `core/configuration/findWorkspace.ts` and, for the socket of the wake service,
`store/messages/wake.ts`. The wall clock is read in `commands/` and `launch/`, by default in `work/ci.ts`, and in
`service/server.ts` for its start time. The remaining layers take these inputs as explicit leading parameters or context
fields.

Within `store/`, `types.ts`, `eventCodec.ts` and the projections in `projections/` sit below
`db.ts`, so every record module can take a `Store`. The store opens through `context.ts`. Its
record families live under `messages/`, `decisions/`, `sessions/` and `work-records/`.
`files/journal.ts` owns the journal on disk, and `maintenance/` holds store verify and prune.

`core/address.ts` owns slugs and addresses, `core/configuration/` owns the layout and the `coordination-kit.json`
schema, `core/files/` owns durable I/O and locks, and `core/cli/` owns the command contract. Within `commands/`,
`harness/` holds `wake next` and `harness extension`, `launch/` the session commands, `setup/` holds `init` and
`project add`, and `store/` groups the message, question, session and store handlers. `completion.ts` derives the
suggestions of bash from `spec.ts`: a new placeholder there needs an entry in its `SOURCES`. `args.ts` and `spec.ts` provide
the shared parser and command forms.

## Agent instructions

`src/work/summaryInstructions.ts` is what `summary start` tells the agent that writes summaries, and
`src/work/reviewInstructions.ts` what `instructions show review` prints. The rules for
[output for agents](../design/coordination.md#output-for-agents) apply to both. Feedback
of one project does not change them. Fix a defect in code, or print the advice only where it applies.
A new rule needs one of these:

- the same problem reported by two projects;
- a blind comparison: at least two agents per version summarize the same work files of one commit, and
  judges who do not know the versions score them. Two runs of one version differ by several points, so
  a small gain proves nothing.

Remove or merge a rule when you add one.

## Release

`VERSION` and `package.json` carry the version, and `make pack` refuses a mismatch. The CLI and its
JSON output, `coordination-kit.json`, the registry schema and on-disk formats follow semver. The
package exports only `./package.json`; Delivery Kit runs `dist/cli.js`. Below 1.0.0,
an incompatible change needs a minor version and any other change a patch version.
One to what the [interface](../reference/commands.md#interface) covers also raises
`coordinationKitInterface` in `package.json`.

`make pack COMMIT=REV OUT=DIR` is the one way to build a release. `REV` is any revision Git
resolves to a commit, and `DIR` an absolute directory that does not exist yet; a failed build
leaves it empty. The target runs `tests/container/pack`, which fills the npm cache volume
`coordination-kit-npm-check` from that commit's lockfile, archives the commit and
builds it in an offline container with four CPUs, a 4 GiB memory ceiling and the pinned Node image;
a missing dependency fails without fallback. CI's `package` job runs the same target. A release is
three files:

- `coordination-kit-VERSION.tgz`, the npm package (`dist/`, `README.md`, the docs `package.json` `files` lists, `LICENSE`, `SOURCE_COMMIT`; not `docs/work/` or `docs/design/simplification.md`);
- `SOURCE_COMMIT`, the exact commit it was built from, also inside the archive;
- `SHA256SUMS`, covering the archive and `SOURCE_COMMIT`.

The release owner pushes the release commit to `main`, verifies every required CI workflow
succeeded for that exact commit, then tags `vVERSION` there and attaches the three files. A
published tag is never moved.
