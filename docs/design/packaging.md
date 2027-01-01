# Packaging

The package is `@andornaut/coordination-kit`. Public interfaces and on-disk formats follow semver.

- **One runtime entry point.** `dist/cli.js` imports only `node:` builtins, and the CLI with its
  JSON output is the only interface. The package exports only `./package.json`.
- **The workspace's version runs.** Commands normally use the workspace's pinned copy in `node_modules`
  or the installed command with [`"kit": "path"`](../reference/configuration.md#the-kit-that-runs).
  Other copies transfer control in the same process so routine writes use one version.
  A newer `init` can upgrade the workspace. The `service` commands run independently because one
  [wake service](../reference/service.md) serves all workspaces.
- **Files a harness loads.** Claude starts `dist/connect.js`, its
  [connector](../reference/messages.md#claude-connector), and Vibe `dist/vibe.js`, its
  [relay](../reference/messages.md#vibe-relay). `dist/grok.js`, the
  [companion](../reference/messages.md#grok-companion), runs beside Grok. `extensions/pi.ts`, the Pi extension, and
  `extensions/pi-roam/`, the Pi Roam plugin folder, are loaded by Pi and Pi Roam, not by the kit. They run
  `dist/cli.js`, which stays the only runtime entry point of the kit itself, and `harness extension` prints their paths.
  The Pi Roam plugin installs from `git:github.com/andornaut/coordination-kit@vX.Y.Z` and runs the `dist/cli.js` that
  each workspace pins or uses; that kit is required, with no bundled fallback.
  [Set up Pi Roam](../guides/run-sessions.md#set-up-pi-roam) gives the release-tag procedure.
- **Packaged contents.** The npm package ships `dist/`, the harness files, the README, the guides and reference
  docs, the design pages other than the simplification policy, `LICENSE` and `SOURCE_COMMIT`. It ships no
  skills; the one of the repository only guides the setup. Work files are not packaged, so packaged docs link to
  them by their repository URL, and lint checks the packaged docs against `package.json` `files`.
- **Isolated checks.** The local checks mount a Git-selected snapshot read-only in stock containers.
  CI uses the same targets and a separate macOS runner. Only changes confined to `docs/` qualify for
  [lint alone](../guides/development.md#ci).
- **Exact releases.** A version tag on a commit of `main` publishes the release, after every CI job passes on that
  commit. The GitHub release and the npm package hold the same archive, built once by `make pack`. The workflow only
  stages the npm package, and the owner approves it with two-factor authentication. The workflow can run
  again, but it sees only published npm versions, so a staged one has to be
  [approved or rejected](../guides/development.md#approve-a-version-on-npm) first. It never replaces a published file,
  and a pushed tag is never moved.

Reference: [checks](../guides/development.md#checks),
[release](../guides/development.md#release).
