# Development

## Set up

Development requires Git, Docker and Node 26.15.1 or later. The packaged CLI has the same Node requirement.
After cloning the repository, install the dependencies and Git hooks.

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
| `make shellcheck`    | ShellCheck on the scripts in `tests/container/` and `tests/macos/`                        |
| `make test`          | Build, then unit and contract tests                                                       |
| `make build`         | Build, then package inspection                                                            |
| `make pack`          | The release archive of one commit; see [release](#release)                                |

`npm run verify` runs `make check`. Except for `pack`, the targets above use the same procedure.

1. `tests/container/admit` exits 75 unless the one-minute load is below twice the CPU count.
2. Node on the host takes a snapshot of the Git checkout, including staged and unstaged changes and
   untracked files Git does not ignore. It omits deleted files.
3. Containers mount the snapshot read-only and run as the host user with four CPUs, a 4 GiB memory
   limit, a read-only root filesystem and no capabilities. ShellCheck reads the snapshot directly
   using `SHELLCHECK_IMAGE`. The Node image pinned by `.nvmrc` copies it to tmpfs, where
   `tests/container/check` runs `npm ci` and the requested scripts.

WORKAROUND: a root override keeps `@earendil-works/pi-roam`, a development dependency, on a patched `ws` for
[GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w) and
[GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525): version 1.12.0 pins `ws` 8.23.2. Remove it when
Pi Roam uses 8.23.4 or later.

WORKAROUND: a root override keeps `markdownlint-cli2` on a patched `katex` for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), because
`micromark-extension-math` 3.1.0 requires `katex` ^0.16.0. Remove it when upstream resolves a
patched `katex` without the override.

The Make targets use the same scripts from `package.json` locally and in CI.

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

For pull requests and pushes to `main`, separate jobs run `make lint`, `make build` and `make test`
in the same containers as local checks. Node on the runner only creates the snapshot.
The `package` job runs `make pack` in a container without Node on the runner. The `macos` job runs
`make macos` directly on a disposable macOS runner to build, exercise the wake service under launchd
and run the tests.

Only lint runs when CI confirms a nonempty diff confined to `docs/` against an ancestor base.
A change to the top-level README runs all jobs, as do forced pushes, new branches and version tags.

## Source layout

`src/` is layered, lowest first. A module imports only from its own layer or a lower one, type-only
imports and re-exports included; tests are exempt. ESLint enforces the order with one
`no-restricted-imports` boundary per layer folder and fails on a `src/` folder that is in no layer.
`import-x/no-cycle` rejects runtime import cycles across `src/`, `scripts/`, `tests/`, `extensions/*.ts` and
`extensions/pi-roam/**/*`, including cycles that cross those path groups. Type-only imports are erased at build
time, so they may form a cycle within one layer. An import whose specifiers are all inline types still loads its
module, so `@typescript-eslint/no-import-type-side-effects` requires it as `import type`.

| Layer | Directory          | Holds                                                                                                                                                          |
| ----- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `core/`            | Identifiers, the persisted JSON form, validation, durable files, locks, the layout, Git reads, the clock, the command contract                                 |
| 2     | `service/`         | The [wake service](../reference/service.md), which imports only `core/` and its protocol in `extensions/pi-roam/service.ts`                                    |
| 3     | `registry/`        | Registry schema, locked updates, resolution and lineage                                                                                                        |
| 4     | `workfiles/`       | The work-file convention: front matter, decision lines, and the work-file checks behind `check`                                                                |
| 5     | `adapters/`        | Claude, Codex, Grok, Pi Roam, Vibe and forge transports, harness session lineage and endpoint selection                                                        |
| 6     | `launch/`          | tmux panes and processes, launching and stopping, trust, startup instructions, groups, the delivery runner, `launch/index.ts`                                  |
| 7     | `store/`           | The event store, its projections and file authority, the records over it, wakes and the store services                                                         |
| 8     | `status/`, `work/` | `status`, projects and work references, the work verbs and Git work sync                                                                                       |
| 9     | `commands/`        | Each command's options, parsing and output                                                                                                                     |
| 10    | `src/*.ts`         | `bin.ts` and `cli.ts`, `connect.ts`, the connector of a Claude session, `grok.ts`, the companion of a Grok session, and `vibe.ts`, the relay of a Vibe session |

Only `commands/` can import `launch/`, and only through `launch/index.ts`. The launch layer cannot import
`workfiles/` or any higher layer, even for types. It uses the `Coordination` interface in
`launch/coordination.ts` for joins, messages, wakes and work. The implementation is in `commands/launch/`.

Only `commands/` reads the host name. The process environment is read in `src/*.ts`, `commands/`, `launch/`,
`core/cli/command.ts`, `core/configuration/findWorkspace.ts` and, for the socket of the wake service,
`store/messages/wake.ts`. `core/configuration/userConfig.ts` gets the path of the user configuration from
`extensions/pi-roam/root.ts`, which reads the environment too. The wall clock is read in `commands/` and `launch/`, by
default in `work/ci.ts`, in `service/server.ts` for its start time, in `grok.ts` for the wait for a second window and in
`core/runWithin.ts` for the grace period of a process that it ends. The remaining layers take these inputs as explicit leading parameters or context fields.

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

`VERSION`, `package.json`, `package-lock.json`, and `plugin.json` and `package.json` in `extensions/pi-roam/` carry the
version, and so do the install commands in `README.md` and `docs/guides/getting-started.md`. `make pack` refuses a
`package.json` that differs from `VERSION`, and `make build` also the two files of the plugin. No check covers the install commands.

Raise `PLUGIN_PROTOCOL` in `extensions/pi-roam/protocol.ts` only for an incompatible change of the plugin's operations: a kit
refuses a plugin with another number. The CLI and its JSON output, `coordination-kit.json`, the registry schema and on-disk formats follow semver. The
package exports only `./package.json`; Delivery Kit runs `dist/cli.js`. Below 1.0.0,
an incompatible change needs a minor version and any other change a patch version.
For incompatible changes to the [interface](../reference/commands.md#interface), also increment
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

### Publish a version

1. Push the release commit to `main` and wait until its CI workflows pass.
2. Tag that commit and push the tag, which starts the `Release` workflow:

   ```sh
   git tag vVERSION COMMIT
   git push origin vVERSION
   ```

3. When the workflow has passed, compare its files with a local build. `diff` prints nothing when they are the same:

   ```sh
   make pack COMMIT=vVERSION OUT=/tmp/local-VERSION
   gh release download vVERSION --dir /tmp/release-VERSION
   diff -r /tmp/local-VERSION /tmp/release-VERSION
   ```

The workflow refuses a tag that differs from `VERSION` or whose commit is not on `main`. It then runs every CI job and
the AI attribution scan on the commit, creates the GitHub release from the files of the `package` job, with an empty
text and marked as latest, and stages the same archive on npm once that is [set up](#set-up-npm). A tag of any other
form, such as a prerelease, starts nothing.

If a run fails:

- For a fault of a runner or a service, run `gh run rerun RUN_ID --failed`, which GitHub allows for 30 days. It repeats
  the failed jobs and those that depend on them. A version that is already published with the same bytes passes; one
  with other bytes fails and stays as it is.
  After a rerun for an older version than the newest, run `gh release edit vNEWEST --latest`, because the rerun marked
  its own as the latest.
- For a fault of the commit, fix it and release the next patch version. A pushed tag is never moved.

### Set up npm

The `npm` job is skipped until the repository variable `NPM_PUBLISH` is `true`. It
[stages](https://docs.npmjs.com/staged-publishing) each version, which is public only after the owner of the npm scope
approved it with two-factor authentication. It signs in by [trusted publishing](https://docs.npmjs.com/trusted-publishers),
so the repository holds no npm token. npm accepts a trusted publisher only for a package that exists, so the owner
stages the first version from their own sign-in:

1. Stage the archive of a GitHub release, with npm 11.15.0 or later. For a new package, npm also publishes an empty
   version `0.0.0-stage`.

   ```sh
   gh release download vVERSION --repo andornaut/coordination-kit --dir /tmp/npm-VERSION
   cd /tmp/npm-VERSION
   sha256sum --check SHA256SUMS
   npm login
   npm stage publish ./coordination-kit-VERSION.tgz --access public
   ```

2. [Approve it](#approve-a-version-on-npm).
3. Shortly before the tag of the next version is pushed, open the package on npmjs.com, then **Settings** and **Trusted
   publishing**, and add GitHub Actions with the owner `andornaut`, the repository `coordination-kit`, the workflow
   `release.yml` and no environment. Leave `npm publish` off: staging is always allowed. npm drops the entry if nothing
   is published through it within two days, so approve that version by then. Otherwise delete the entry and add it again.
4. Turn the job on: `gh variable set NPM_PUBLISH --body true --repo andornaut/coordination-kit`.
5. After the first version of the workflow is public, open **Publishing access** in the package settings and select
   "Require two-factor authentication and disallow tokens".

### Approve a version on npm

Open **Staged Packages** on npmjs.com, or run `npm stage list @andornaut/coordination-kit`. Compare the file with the
GitHub release: `npm stage download STAGE_ID`, then `sha256sum`. Approve it on the site or with
`npm stage approve STAGE_ID`. `npm stage reject STAGE_ID` removes it.

The `npm` job sees only published versions. Before you run it again, reject a version that it has already staged, or
approve that one instead.
