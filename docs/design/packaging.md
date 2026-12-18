# Packaging

The package is `@andornaut/coordination-kit`. Public interfaces and on-disk formats follow semver.

- **One runtime entry point.** `dist/cli.js` imports only `node:` builtins. The public build APIs
  are explicit `build/` subpaths whose bundles share their common modules through `dist/chunks/`,
  so every subpath sees one instance of each module.
- **Packaged contents.** The npm package ships `dist/`, the README, the guides and reference docs,
  the design summaries, the bundled skills, `LICENSE` and `SOURCE_COMMIT`. Work files are not
  packaged, so packaged docs link to them by their repository URL, and lint checks the packaged
  docs against `package.json` `files`.
- **Isolated checks.** The `make` targets run the checks in stock containers with a Git-selected
  snapshot of the checkout mounted read-only. CI runs the same npm commands natively, and a
  docs-only change runs lint alone.
- **Exact releases.** Releases are cut from `main` only after every required CI workflow passes
  on the exact commit, and a published tag is never moved.

Reference: [libraries](../reference/libraries.md),
[developing](../guides/development.md#developing),
[compatibility and releases](../guides/development.md#compatibility-and-releases).

## Work items

| ID      | Title                                                            | Link                                                                                       |
| ------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0011 | Check packaged docs on docs-only changes                         | [ck-0011.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0011.md) |
| ck-0012 | Link packaged docs to unpackaged work files on GitHub            | [ck-0012.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0012.md) |
| ck-0047 | Refactor for structure, encapsulation and simplicity             | [ck-0047.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0047.md) |
| ck-0048 | Check import cycles in scripts and tests                         | [ck-0048.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0048.md) |
| ck-0049 | Test internals through their module interfaces                   | [ck-0049.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0049.md) |
| ck-0050 | One command wrapper and explicit clock, environment and hostname | [ck-0050.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0050.md) |
| ck-0054 | Reject inline type-only imports that load their module           | [ck-0054.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0054.md) |
| ck-0058 | Release Coordination Kit 7.3.0 and qualify client migration      | [ck-0058.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0058.md) |
| ck-0059 | Audit the Coordination Kit documentation                         | [ck-0059.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0059.md) |
| ck-0060 | Add approved Dependabot coverage for Coordination Kit            | [ck-0060.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0060.md) |
| ck-0070 | Document first use of Coordination Kit                           | [ck-0070.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0070.md) |
| ck-0072 | Organize Coordination Kit source by responsibility               | [ck-0072.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0072.md) |
| ck-0073 | Package Coordination Kit lifecycle and status skills             | [ck-0073.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0073.md) |
| ck-0075 | Package the agent cleanup skill                                  | [ck-0075.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0075.md) |
| ck-0076 | Manage reusable skills from project setup                        | [ck-0076.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0076.md) |
| ck-0079 | Document how agents start Coordination Kit sessions              | [ck-0079.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0079.md) |
| ck-0080 | Standardize documentation navigation across adopting projects    | [ck-0080.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0080.md) |
| ck-0082 | Organize documentation into guides and reference                 | [ck-0082.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0082.md) |
| ck-0099 | Audit the Coordination Kit 10.5 documentation                    | [ck-0099.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0099.md) |
| ck-0101 | Reduce routinely executed tests                                  | [ck-0101.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0101.md) |
| ck-0124 | Qualify markdownlint-cli2 0.24.2                                 | [ck-0124.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0124.md) |
| ck-0125 | Qualify Node 24.23.0 for source checks                           | [ck-0125.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0125.md) |
| ck-0126 | Update setup-node to v7.2.0                                      | [ck-0126.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0126.md) |
| ck-0128 | Patch minimatch in source checks                                 | [ck-0128.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0128.md) |
| ck-0129 | Patch all minimatch resolutions in source checks                 | [ck-0129.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0129.md) |
| ck-0130 | Clarify setup and normalize CLI diagnostics                      | [ck-0130.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0130.md) |
| ck-0137 | Qualify Node 24.24.0 for source checks                           | [ck-0137.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0137.md) |
| ck-0140 | Patch minimatch to 11.0.12 in source checks                      | [ck-0140.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0140.md) |
| ck-0145 | Refresh compatible development and CI tooling                    | [ck-0145.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0145.md) |
| ck-0148 | Focus the documentation on current workflows                     | [ck-0148.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0148.md) |
| ck-0149 | Remove permission checks from Coordination Kit                   | [ck-0149.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0149.md) |
| ck-0152 | Stage the move of full delivery configuration validation         | [ck-0152.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0152.md) |
| ck-0156 | Make CLI command forms consistent                                | [ck-0156.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0156.md) |
| ck-0157 | Prepare and verify a stable coordinator role identity            | [ck-0157.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0157.md) |
| ck-0158 | Simplify CLI help and stage command consolidation                | [ck-0158.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0158.md) |
| ck-0161 | Install pinned tool archives and refresh managed skills          | [ck-0161.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0161.md) |
| ck-0187 | Remove the build API subpaths no kit imports                     | [ck-0187.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0187.md) |
| ck-0202 | Remove the upgrade guide and kit-written ignore rules            | [ck-0202.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0202.md) |
| ck-0210 | Align the docs with the stack's shared layout                    | [ck-0210.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0210.md) |
