# Packaging

The package is `@andornaut/coordination-kit`. Public interfaces and on-disk formats follow semver.

- **One runtime entry point.** `dist/cli.js` imports only `node:` builtins, and the CLI with its
  JSON output is the only interface. The package exports only `./package.json`.
- **The workspace's version runs.** A copy on `PATH` hands over to the one in the root's `node_modules`, or with
  [`"kit": "path"`](../reference/configuration.md#the-kit-that-runs) every copy to the user's command, in the same
  process, except when a newer copy runs `init` to upgrade the root, and for the `service` commands, because one
  [wake service](../reference/service.md) serves every workspace. Routine commands therefore do not write one store with two
  versions.
- **Files a harness loads.** Claude starts `dist/connect.js`, its
  [connector](../reference/messages.md#claude-connector). `extensions/pi.ts`, the Pi extension, and
  `extensions/pi-roam/`, the Pi Roam plugin folder, are loaded by Pi and Pi Roam, not by the kit. They run
  `dist/cli.js`, which stays the only runtime entry point of the kit itself, and `harness extension` prints their paths.
  The Pi Roam plugin installs from `git:github.com/andornaut/coordination-kit@vX.Y.Z` and runs the `dist/cli.js` that
  each workspace pins or uses; that kit is required, with no bundled fallback.
  [Set up Pi Roam](../guides/run-sessions.md#set-up-pi-roam) gives the release-tag procedure.
- **Packaged contents.** The npm package ships `dist/`, the harness files, the README, the guides and reference
  docs, the design pages other than the simplification policy, `LICENSE` and `SOURCE_COMMIT`. It ships no
  skills; the one of the repository only guides the setup. Work files are not packaged, so packaged docs link to
  them by their repository URL, and lint checks the packaged docs against `package.json` `files`.
- **Isolated checks.** The `make` targets run the checks in stock containers with a Git-selected
  snapshot of the checkout mounted read-only. CI runs the same `make` targets, and a
  docs-only change runs lint alone.
- **Exact releases.** Releases are cut from `main` only after every required CI workflow passes
  on the exact commit, and a published tag is never moved.

Reference: [checks](../guides/development.md#checks),
[release](../guides/development.md#release).
