---
title: CLI, packaging and source structure
read-when: You change commands, configuration, exports, docs, module layout, tests or checks
---

## Current state

The package ships the `coordination-kit` CLI as `dist/cli.js`, Claude's connector as `dist/connect.js`, Vibe's relay as `dist/vibe.js`, Grok's companion as `dist/grok.js`, the Pi extension and the Pi Roam
plugin. Delivery Kit builds on this kit through its CLI. The Pi Roam plugin installs from
`git:github.com/andornaut/coordination-kit@vX.Y.Z` and requires each workspace's pinned `dist/cli.js`, or the user's
command with `"kit": "path"`, with no bundled fallback. [Set up Pi Roam](../guides/run-sessions.md#set-up-pi-roam) gives the release-tag procedure. `src/` is
layered; see [source layers](../design/architecture.md#source-layers).

## Decisions

- The kit works without Delivery Kit (ck-0001) and reads its state only through its CLI
  ([boundaries](../design/architecture.md#boundaries)). The delivery runner sends notices with
  `msg send --from` (ck-0155).
- The [numbered interface](../reference/commands.md#interface) lists what Delivery Kit reads,
  including the CLI, JSON output and work files. The package exports only `./package.json` (ck-0187).
  `coordinationKitInterface` in `package.json` counts incompatible changes to what Delivery Kit reads
  (ck-0288), which checks it instead of the version (ck-0257).
- The root is `--workspace`, else `COORDINATION_KIT_WORKSPACE`, else the working directory or the known workspace that has its
  checkout (ck-0339), else the workspace of the project that the command names
  ([root](../reference/commands.md#root)). Global options are accepted anywhere before `--` (ck-0217).
- One specification gives the options of a command for both parsing and help (ck-0032). `--help` on a command prints its
  syntax and summary (ck-0071).
- A test checks that the help of each command names every option that the command parses, because the two had drifted
  apart (ck-0238).
- Commands that take an address use `PROJECT` or `PROJECT/ROLE`. A work reference is
  `PROJECT:WORK_ID`, or `WORK_ID` alone for the project holding the working directory, else the only
  project; `msg send --to` needs the full form ([addresses](../reference/commands.md#addresses)).
- Uniquely determined selections are defaults. A value stays explicit when it identifies a target,
  supplies evidence or chooses between materially different actions (ck-0077). Commands that rewrite
  or delete state act directly, without a preview (ck-0217).
- `parseOptions` parses the command verbs other than `help`, and `verbFamily` in
  `src/commands/args.ts` runs most of them; `src/cli.ts` handles global options, help and version. A
  repeated single-value option exits 2, while list options repeat (ck-0050).
- Surplus or blank positionals and blank values are usage errors. A usage error exits 2, names the option or the missing argument, though not a surplus or blank
  positional, never gives an option's value, and adds one `Hint:` line (ck-0217). A refusal exits
  3 as `coordination-kit: WORKSPACE: REASON (CODE)` or `coordination-kit: WORKSPACE: CODE`, without the workspace when the message has its path, then a line for each blocker, or as one JSON
  line with `--format json`. Any other failure exits 1, such as a transient one, and so does a report that finds problems, except that
  `status` counts only the sources that it could not read (ck-0262).
- A duration option takes a whole number with a unit, such as `30s` or `15m`, or `0`. Another bare number is a usage error
  (ck-0220).
- A Boolean that can be omitted should default to `false`, in options, configuration and code. Where the other default is
  wanted, it takes a positive name for the other state, or becomes an enum (ck-0233, ck-0234,
  [simplification policy](../design/simplification.md#trust-and-metadata)).
- Commands print text by default and JSON with `--format json`, except `help`, `wake next`, `service unit`,
  `harness extension` and the `completion` commands, which print one format (ck-0259). A closed stdout pipe keeps the exit
  result and prints no stack trace (ck-0130).
- Library code takes the clock, environment and host name as explicit parameters or context fields (ck-0050). Only
  `commands/` reads the host name. [Source layout](../guides/development.md#source-layout) lists the few modules that
  read the process environment or the wall clock (ck-0297).
- `--version --format json` reports the version, the interface number and the SHA-256 of
  `dist/cli.js`. From source the digest is 64 zeros (ck-0262).
- `coordination-kit.json` has schema 4 (ck-0287). Unknown keys are refused as `config-invalid`, so a
  new key is a schema decision of this kit alone (ck-0232).
- What an agent has to do is in the commands. The kit neither reads nor writes `AGENTS.md`:
  `session join` prints the command prefix and the rules, and the startup message of `session start` gives the prefix and names
  `instructions show work` for the rules (ck-0292). The package ships no skills (ck-0251).
- `package.json` `files` is the only list of packaged docs. Each entry is an exact path or a
  deliberate `!` exclusion (ck-0011).
- `npm run lint:docs` runs in the lint job that CI always runs, because docs-only changes skip the
  build, test and package jobs (ck-0011).
- Packaged docs link to `docs/work/` and `docs/summaries/` by repository URL, since those files are
  not in the package. A relative link to an unpackaged file fails lint (ck-0012).
- Only `README.md` sits directly under `docs/`. It maps guides, reference, design, summaries and
  work, and the root README is a landing page (ck-0082). Each project names its own design topics
  (ck-0067).
- ESLint guards imports over `src/`, `scripts/`, `tests/`, `extensions/*.ts` and
  `extensions/pi-roam/**/*`. `import-x/no-cycle` rejects runtime cycles across those five path groups, and a `no-restricted-imports` boundary for each folder of `src/`, except in tests and their helpers, also rejects upward type-only imports and re-exports.
  Type-only cycles within a layer are allowed (ck-0048).
- `@typescript-eslint/no-import-type-side-effects` requires `import type` when every specifier is a
  type, because an inline type-only import still loads its module at runtime (ck-0054).
- Check and release containers have a fixed 4 GiB memory limit (ck-0030). Local check containers
  receive only tracked and non-ignored working files (ck-0132).
- Routine tests use representative cases for the shared parser and keep distinct recovery,
  durability, authorization and external contract checks (ck-0101). The `contract` Vitest project runs
  black-box cases against the built `dist/cli.js` and focused source-module cases with external peers
  stubbed (ck-0222, [`vitest.config.ts`](../../vitest.config.ts)).
- Package inspection emits one receipt with the archive digest and the package and CLI versions,
  claims no source commit, and removes its scratch on success and failure (ck-0118).
- `.nvmrc` pins Node 26.15.1 for local checks and CI (ck-0125, ck-0295). Node 26.15.1 or later is
  required for development and the packaged CLI (ck-0304).
- `typescript` is an alias of TypeScript 6, because `typescript-eslint` accepts no version from 6.1 on. `npm run check`
  uses TypeScript 7 through the alias `typescript-7`. Use one version once `typescript-eslint` supports 7 (ck-0145,
  [`package.json`](../../package.json)).
