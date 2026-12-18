# Getting started

- [Set up a standalone project](#set-up-a-standalone-project) to track and review work in one Git repository.
- [Set up an app workspace](#set-up-an-app-workspace) to coordinate roles across apps.
- [Join an existing workspace](#join-an-existing-workspace) from a configured role.
- [Share work through Git](#share-work-through-git) across checkouts.

## Get the CLI

You need Node 24.21.0 or later, Git and `flock`. For a new setup, download the archive and
verification files from the same [public release][release]. If you are joining a workspace,
skip to [Define the CLI helper](#define-the-cli-helper) and use the installed pin.

```sh
kit_version=${kit_version:?Set kit_version to the selected release without the v prefix}
kit_release="https://github.com/andornaut/coordination-kit/releases/download/v$kit_version"
kit_archive="coordination-kit-$kit_version.tgz"
kit_dir="$HOME/.local/share/coordination-kit/$kit_version"
mkdir -p "$kit_dir"
(
  set -e
  cd "$kit_dir"
  for asset in "$kit_archive" SOURCE_COMMIT SHA256SUMS; do
    curl -fLO "$kit_release/$asset"
  done
  sha256sum -c SHA256SUMS
  tar -xzf "$kit_archive"
  cmp SOURCE_COMMIT package/SOURCE_COMMIT
)
```

Both checksums should report `OK` and the `SOURCE_COMMIT` files should match. Stop if verification fails.

### Define the CLI helper

Set `root` to the absolute path of the primary checkout that holds `coordination-kit.json`. For
standalone use, set `cli` to `"$kit_dir/package/dist/cli.js"`. For a shared workspace, set it to
the workspace's installed `"$root/node_modules/@andornaut/coordination-kit/dist/cli.js"`.

```sh
ck() {
  node "${cli:?set the CLI path}" --root "${root:?set the primary checkout path}" "$@"
}
ck --version
```

Confirm the version matches the verified release or the workspace pin. Keep the helper in the
shell that runs the commands, including in a linked worktree. Every command takes its root from
`--root`, then `COORDINATION_KIT_ROOT`, then the working directory
([commands](../reference/commands.md#usage)).

### Install pinned archives in a checkout

To install the CLI in a repository without an npm manifest, commit a `tool-pins.json` like this
in the primary checkout. Replace all four values with those of your verified release.

```json
{
  "schema": 1,
  "packages": {
    "@andornaut/coordination-kit": {
      "version": "20.4.0",
      "archive": "coordination-kit-20.4.0.tgz",
      "sha256": "SHA256_OF_THE_ARCHIVE",
      "sourceCommit": "SOURCE_COMMIT_OF_THE_RELEASE"
    }
  }
}
```

Use stable versions and the exact release filenames. Add an optional `@andornaut/delivery-kit`
entry with the same fields to install both in one checkout. Ignore `/node_modules/`, place the
pinned archives in a local directory and run [`install`](../reference/commands.md#install).

```sh
ck install --archives "$kit_dir"
cli="$root/node_modules/@andornaut/coordination-kit/dist/cli.js"
ck --version
```

`install` verifies each archive's checksum and source commit against its pin, stages the package
and selects it at its usual `node_modules/@andornaut/` path. It needs no network or npm. It
refuses npm-owned package paths and local edits to an installed selection. Each selection is
atomic: repeat the same command after an interruption. To upgrade or roll back, change the
tracked pins and rerun with the matching archives. Omitting a package does not uninstall it.
Installation starts no sessions.

## Set up a standalone project

No kit writes `.gitignore`. In the primary checkout of an existing Git repository, ignore every
kit's state folder, including `.coordination-kit/`, which the store requires; `init` refuses with
`state-not-ignored` otherwise. To keep role and item worktrees untracked, also ignore
`.worktrees/`. Then use the helper with the verified archive and run
[`init`](../reference/commands.md#init).

```sh
printf '/.*-kit/\n.worktrees/\n' >> "$root/.gitignore"
ck init
```

`init` writes a schema 2 `coordination-kit.json` with one app at `.`, named after the checkout
directory unless you pass `--project ID`. For an app with several roles, pass `--role ROLE` once
per role. It creates `docs/work/` and the local registry, and adds a managed section to an
untracked `AGENTS.md` that gives agent sessions the exact CLI command prefix. With several roles
it also sets `"briefRoot": "docs/roles"` and writes a placeholder
[brief](../reference/configuration.md#role-briefs) for each role there, such as
`docs/roles/maintainer.md`; a single-role project needs no brief.
Review starts disabled. For a checkout named `ops`:

```json
{
  "apps": {
    "ops": {
      "path": "."
    }
  },
  "schema": 2
}
```

Configure [review stages](standalone.md#review-and-merge) in `coordination-kit.json`, then commit
it and `.gitignore`. Back up the ignored `.coordination-kit/` directory separately. Create each
role's worktree as [install and initialize](standalone.md#install-and-initialize) shows, start
your agent session there, [join](#start-or-resume-a-registered-session) and follow the
[standalone walkthrough](standalone.md#start-and-build).

## Set up an app workspace

Follow [Demo 1](shared-workspace-demo.md#demo-1-set-up-the-workspace-and-exchange-a-message)
to install the verified archive, configure an app with two roles, join two sessions and
exchange a first message. Use the [CLI helper](#define-the-cli-helper) with the workspace's
primary checkout as the root. The demo uses Coordination Kit alone. Add
[Workspace Kit](https://github.com/andornaut/workspace-kit#install-in-a-workspace) to plan,
start and stop sessions, and [Delivery Kit](https://github.com/andornaut/delivery-kit) for
gates and coordinated delivery.

### Rename an app or a role

[`rename`](../reference/commands.md#rename) renames an app, `ck rename OLD NEW`, or one role of an
app, `ck rename APP/OLD APP/NEW`. Run it as the operator or from a session of that app, with no
open handoff for the renamed roles. Commit `coordination-kit.json` afterwards, then update the
scripts, briefs and other kits' configuration that name the former ID: it no longer addresses
anything. Bound sessions keep their bindings under the new name, and their history reads under it.

To rename the workspace coordinator, the app at `.`, rename its app. It keeps receiving
[wake failure reports](../reference/configuration.md#wake-failure-reports):

1. Finish or cancel any open handoff of the coordinator.
2. From the coordinator's session, or a plain shell, run `ck rename game-coordinator games-workspace`.
   It renames the app in `coordination-kit.json`, records
   `"renamed": {"game-coordinator": "games-workspace"}`, renames the registry key with its
   bindings and moves `.coordination-kit/handoffs/game-coordinator/`.
3. Commit `coordination-kit.json`.
4. Run `ck join` in the coordinator's session: it prints the new role. Messages, questions,
   holds and work recorded as `game-coordinator` read as `games-workspace`.

### Add Delivery Kit to an existing standalone project

Keep the existing configuration, registry and coordination state. The standalone app ID
identifies the Delivery Kit app. Follow the
[Delivery Kit setup guide](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/single-app.md#add-delivery-to-an-existing-standalone-coordination-kit-project)
to configure its runner. Delivery Kit sends its notices with
[`msg send`](../reference/messages.md#send-a-message), so `coordination-kit.json` needs no
delivery settings.

## Start or resume a registered session

Commands identify the caller from the session environment: `CLAUDE_CODE_SESSION_ID` for Claude
and `CODEX_THREAD_ID` for Codex. A plain shell without either is the operator. There are no
identity flags.

In a new agent session, bind the session to its role once with
[`join`](../reference/commands.md#join) and the role's address: `APP/ROLE`,
`APP --default-role` for the app's `defaultRole`, or `APP` alone for a single-role app. A bare
`APP` of an app with several roles is refused with `role-ambiguous`.

```sh
ck join ops
```

The first bind registers the session for the role, records the session start and installs the
managed skills for the session's harness into the role's
[worktree](../reference/configuration.md#role-worktrees), `<app dir>/.worktrees/<role>` (`default`
for a single-role app), or into the app's directory while that does not exist. Later, run `join`
alone to resume the binding. It prints the role, its counts of open messages,
questions and holds, and its checkpoint path, and syncs the managed skills again after a
Coordination Kit upgrade. After Claude `/clear`, `join` rebinds the new conversation when its
transcript proves the `/clear`.

`join` refuses a plain shell with `session-required`, a role bound to another conversation with
`role-bound` and a session bound to another role with `caller-bound`. When a role's session has
ended, `join ADDRESS --replace` from a new session on the same harness takes the role over.

### Join an existing workspace

Use the [CLI helper](#define-the-cli-helper) with the workspace's installed pin and primary
checkout. In your agent session, run the following, with your role's address.

```sh
ck join dashboard/builder
ck msg inbox
```

`msg inbox` records collection and prints every open message with its body. After acting on a
message, run `ck msg close ID` with its exact ID. A message stays open, and `msg inbox` keeps
printing it, until you close or transfer it. See the [messages reference](../reference/messages.md).

## Share work through Git

[Git work sync](standalone.md#share-work-through-git) works in standalone projects and shared
workspaces. `work sync` creates the local journal cursor on first use and publishes work
metadata to a journal branch on the app's remote: `coordination-kit-work` for an app at its
checkout root, or `coordination-kit-work-APP` for an app in a subdirectory. Anyone who can read
the repository can read that branch.

To inspect sync output before publishing real work, run sync in a disposable copy with a local
bare Git remote and inspect the resulting branch there.

[release]: https://github.com/andornaut/coordination-kit/releases
