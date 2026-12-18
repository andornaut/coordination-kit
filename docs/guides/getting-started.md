# Getting started

## Prerequisites

Coordination Kit is layer 1 of the [stack](../../README.md#stack) and needs no other kit.

- Node 24.21.0 or later.
- Git.
- `flock` (from util-linux).
- `curl`, `sha256sum` and `tar` to download and verify a release.
- Optionally `gh` or `glab`, authenticated, for the forge steps of `work pr` and `work merge`.

## Choose a path

- [Set up a standalone project](#set-up-a-standalone-project) to track and review work in one Git repository.
- [Set up an app workspace](#set-up-an-app-workspace) to coordinate roles across apps.
- [Join an existing workspace](#join-an-existing-workspace) from a configured role.
- [Share work through Git](#share-work-through-git) across checkouts.

## Get the CLI

For a new setup, download the archive and verification files from the same [public release][release]. If you are joining a workspace,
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

To install the CLI in a repository without an npm manifest, commit a
[`tool-pins.json`](../reference/configuration.md#tool-pins) in the primary checkout with the values
of your verified release, optionally with a Delivery Kit pin. Ignore `/node_modules/`, place the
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
kit's state folder, including `.coordination-kit/`, which the store requires ([why](../design/architecture.md#where-records-live)); `init` refuses with
`state-not-ignored` otherwise. To keep worker worktrees untracked, also ignore `.worktrees/`. Then use the helper with the verified archive and run
[`init`](../reference/commands.md#init).

```sh
printf '/.*-kit/\n.worktrees/\n' >> "$root/.gitignore"
ck init
```

`init` writes a schema 2 `coordination-kit.json` with one app at `.`, named after the checkout
directory unless you pass `--app ID`. For an app with several roles, pass `--role ROLE` once
per role. It creates `docs/work/` and the local registry, and adds a managed section to an
untracked `AGENTS.md` that gives agent sessions the exact CLI command prefix. With several roles
it also writes placeholder [role instructions](../reference/configuration.md#instructions) for
each role in the default instructions root, such as `docs/roles/maintainer.md`; a single-role
project needs none.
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
it and `.gitignore`. [Back up](operations.md#back-up-and-verify-the-store) the ignored
`.coordination-kit/` directory separately. Start your
agent session in the primary checkout, [join its role](#start-or-resume-a-registered-session) and
follow the [standalone walkthrough](standalone.md#start-and-build).

## Set up an app workspace

Follow [Demo 1](shared-workspace-demo.md#demo-1-set-up-the-workspace-and-exchange-a-message)
to install the verified archive, configure an app with two roles, join two sessions and
exchange a first message. Use the [CLI helper](#define-the-cli-helper) with the workspace's
primary checkout as the root. The demo uses Coordination Kit alone. Add
[Workspace Kit](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/getting-started.md#install-and-register-the-workspace) to plan,
start and stop sessions, and [Delivery Kit](https://github.com/andornaut/delivery-kit) for
gates and coordinated delivery.

### Add Delivery Kit to an existing standalone project

Keep the existing configuration, registry and coordination state. The standalone app ID
identifies the Delivery Kit app. Follow the
[Delivery Kit setup guide](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md#an-existing-coordination-kit-workspace)
to configure its runner. Delivery Kit sends its notices with
[`msg send`](../reference/messages.md#send-a-message), so `coordination-kit.json` needs no
delivery settings.

## Start or resume a registered session

Commands identify the caller from the session environment: `CLAUDE_CODE_SESSION_ID` for Claude
and `CODEX_THREAD_ID` for Codex. A plain shell without either is the operator. There are no
identity flags.

In a new agent session, bind the session to its role once with
[`role join`](../reference/commands.md#role-join) and the role's address: `APP/ROLE`,
`APP --default-role` for the app's `defaultRole`, or `APP` alone for a single-role app. A bare
`APP` of an app with several roles is refused with `role-ambiguous`.

```sh
ck role join ops
```

The first bind registers the session for the role, records the session start and installs the
managed skills for the session's harness into the app's directory in its primary checkout, where
every role works ([role directories](../reference/configuration.md#role-directories)). Later, run
`role join` alone to resume the binding. It prints the role, its counts of open messages,
questions and holds, and its checkpoint path, and syncs the managed skills again after a
Coordination Kit upgrade. After Claude `/clear`, `role join` rebinds the new conversation when its
transcript proves the `/clear`.

`role join` refuses a plain shell with `session-required`, a role bound to another conversation with
`role-bound` and a session bound to another role with `caller-bound`. When a role's session has
ended, `role join ADDRESS --replace` from a new session on the same harness takes the role over.

### Join an existing workspace

Use the [CLI helper](#define-the-cli-helper) with the workspace's installed pin and primary
checkout. In your agent session, run the following, with your role's address.

```sh
ck role join dashboard/builder
ck msg inbox
```

`msg inbox` records collection and prints every open message with its body. After acting on a
message, run `ck msg close ID` with its exact ID. A message stays open, and `msg inbox` keeps
printing it, until you close it. See the [messages reference](../reference/messages.md).

## Share work through Git

[Git work sync](standalone.md#share-work-through-git) shares work metadata across checkouts, in
standalone projects and shared workspaces, through a journal branch on the app's remote that
anyone who can read the repository can read. To inspect sync output before publishing real work,
run sync in a disposable copy with a local bare Git remote and inspect the resulting branch there.

## Next step

Follow the [work-item workflow](standalone.md#start-and-build) and run the project day to day with
the [operations guide](operations.md). To deliver each app on a schedule behind gates, continue
with [Delivery Kit's getting started](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md),
layer 2 of the stack.

[release]: https://github.com/andornaut/coordination-kit/releases
