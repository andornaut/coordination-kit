# Packaging

The package is `@andornaut/coordination-kit`. Public interfaces and on-disk formats follow semver.

- **One runtime entry point.** `dist/cli.js` imports only `node:` builtins, and the CLI with its
  JSON output is the only interface. The package exports only `./package.json`.
- **Packaged contents.** The npm package ships `dist/`, the README, the guides and reference docs,
  the design summaries, the bundled skills, `LICENSE` and `SOURCE_COMMIT`. Work files are not
  packaged, so packaged docs link to them by their repository URL, and lint checks the packaged
  docs against `package.json` `files`.
- **Isolated checks.** The `make` targets run the checks in stock containers with a Git-selected
  snapshot of the checkout mounted read-only. CI runs the same npm commands natively, and a
  docs-only change runs lint alone.
- **Exact releases.** Releases are cut from `main` only after every required CI workflow passes
  on the exact commit, and a published tag is never moved.

Reference: [developing](../guides/development.md#developing),
[compatibility and releases](../guides/development.md#compatibility-and-releases).
