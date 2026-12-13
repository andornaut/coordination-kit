# Getting started

- [Set up a standalone project](#set-up-a-standalone-project) to track and review tasks in one Git repository.
- [Set up an app workspace](#set-up-an-app-workspace) to coordinate roles across repositories.
- [Join an existing workspace](#join-an-existing-workspace) from a session the operator has registered.

## Get the CLI

You need Node 24.21.0 or later, Git and `flock`. For a new setup, download the archive and
verification files from the same [public release][release]. If you are joining a workspace,
skip to [Define the CLI helper](#define-the-cli-helper) and use the installed pin.

```sh
kit_version=14.1.0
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

Set `root` to the absolute path of the primary checkout. For standalone use, set `cli` to
`"$kit_dir/package/dist/cli.js"`. For a shared workspace, set it to the workspace's installed
`"$root/node_modules/@andornaut/coordination-kit/dist/cli.js"`.

```sh
ck() {
  node "${cli:?set the CLI path}" --root "${root:?set the primary checkout path}" "$@"
}
ck --version
```

Confirm the version matches the verified release or the workspace pin. Keep the helper in the
shell that runs the commands, including when working in a linked worktree. For commands that need
the app repository itself, use the [CLI root rules](../reference/commands.md#usage).

### Install pinned archives in a checkout

With an installer-capable Coordination Kit CLI, commit a `tool-pins.json` like this in
the primary checkout. This installs portable tools in repositories that use
Ansible, Go or any other stack, without creating an npm manifest. This example
pins the verified Coordination Kit 14.1.0 archive.

```json
{
  "schema": 1,
  "packages": {
    "@andornaut/coordination-kit": {
      "version": "14.1.0",
      "archive": "coordination-kit-14.1.0.tgz",
      "sha256": "4a0cdaf563cd313589937fbbe3c6c4dc64b2860dd218a8c910e3029508e1fd56",
      "sourceCommit": "5e7f7cbe31a66258b3c9fcacab3f2b6f4acde24e"
    }
  }
}
```

For each pin, verify the archive checksum and source commit against the release.
Use stable versions and the exact release filenames. Add an optional
`@andornaut/delivery-kit` entry with the same fields to install both in one checkout.
Ignore `/node_modules/`, place the pinned archives in a local directory and run:

```sh
ck tools install --archives "$archive_dir"
cli="$root/node_modules/@andornaut/coordination-kit/dist/cli.js"
ck --version
```

Both packages keep their usual `node_modules/@andornaut/` paths. Archive installs
select verified package directories under the same scope. npm-owned package paths and
declarations are refused in archive mode. Continue using your existing package manager
for npm installs. No network or npm is needed for archive installation.

Keep the archive files for repeats. The installer checks every requested archive and
stages its files before changing selected paths. It checks existing package bytes
before replacing a selection, and refuses local edits. To upgrade or roll back, change
the tracked pins explicitly and rerun with the matching archives. Each package selection
is atomic. Repeat the same command after interruption to finish selecting all requested
packages. Omitting a package does not uninstall it.

A managed skills manifest in `.claude/skills/.coordination-kit.json` or
`.agents/skills/.coordination-kit.json` opts that harness into refresh. The newly verified
Coordination Kit runs its existing project sync. Installation reports per-harness
results, including the exact conflicting path and reason, and exits nonzero on a
conflict. Successful package selections remain in place. Locally edited and app-owned
skills are preserved. Installation does not register sessions or start runners.

## Set up a standalone project

From the primary checkout of an existing Git repository, use the helper above with the
verified archive.

```sh
ck init --preview
ck init
```

The preview lists the planned changes. Bare `init` infers the project ID,
defaults to `maintainer` and sets review mode to `off`. Start tracking work with
the [standalone task walkthrough](standalone.md#start-and-build). Commit
`coordination-kit.json` and the ignore rule. Keep the runtime state in the primary
checkout and back it up separately.

### Register a standalone session

Register a session for routed messages, session tracking or handoffs.

```sh
ck project register --role maintainer --harness codex --native-id "${maintainer_thread:?}"
```

Run `ck project register` from the sole role’s session when exactly one
native harness ID is present. See [session defaults](../reference/commands.md#session-defaults).
For explicit registration, use the real Codex conversation ID. For Claude, pass `--harness claude` and its session ID.

For collaboration, [register two roles](standalone.md#add-a-second-agent) in the
same repository and use the durable inbox.

## Set up an app workspace

Follow [Demo 1](shared-workspace-demo.md#demo-1-set-up-the-workspace-and-exchange-a-message)
to pin the verified archive, configure two roles, seed the registry through the library and
exchange a first message. Use the [CLI helper](#define-the-cli-helper) with the primary
coordinator checkout for session and inbox commands. The demo uses Coordination Kit
alone. Add [Workspace Kit](https://github.com/andornaut/workspace-kit#install-in-a-workspace)
for session planning and startup. Coordination Kit and Workspace Kit can run together
without Delivery Kit. Add Delivery Kit for gates and coordinated delivery.

For an existing installation, see [Upgrade a shared workspace](upgrading.md#upgrade-a-shared-workspace).

### Add Delivery Kit to an existing standalone project

For a fresh one-app integration, use the app checkout as the workspace and set its
app path to `.`. Follow [Delivery Kit’s single-app setup](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/single-app.md#one-app-with-coordination-kit).
Use the companion workspace below when you already have standalone task records.

Keep the standalone checkout and its task records at their current root. To
coordinate delivery for that checkout, create a separate Git workspace beside
it. Install the two pinned tools in the workspace with
[`tools install`](#install-pinned-archives-in-a-checkout).

For example, if the existing checkout is `../sample` relative to the new
workspace, write this `coordination-kit.json` in the workspace:

```json
{
  "schema": 1,
  "timezone": "UTC",
  "wakeMinutes": [],
  "apps": {
    "sample": { "name": "Sample", "path": "../sample", "roles": ["maintainer"] }
  },
  "kits": {},
  "sharedRoles": []
}
```

1. Use the [registry setup](../reference/configuration.md#registry-seed-example) to bind
   the workspace role to its operator conversation. Set the role's worktree to
   `../sample` and `operations.sample.busOwner` to `maintainer`.
2. Add `delivery-kit.json` in the app checkout with the repository's gate,
   delivery settings and report recipient. Configure the packaged adapter
   in the workspace using the installed Delivery Kit guide.
3. Run Delivery Kit's configuration check from the workspace:

   ```sh
   node node_modules/@andornaut/delivery-kit/dist/cli.js --root "$PWD" check-config --app sample
   ```

Use the original primary checkout as the repository root for its standalone `task`
commands. For `work` commands on a tracked work file, select that repository and
the live workspace with `--repository-root APP --coordinator-root WORKSPACE`.
Use the workspace root for `work find`, session, inbox and delivery commands.
Configure delivery and record any required approval before starting a runner.

## Start or resume a registered session

### Join an existing workspace

Use the [CLI helper](#define-the-cli-helper) with the coordinator's installed pin and primary
checkout. Run these commands in your registered conversation. The CLI uses
`CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID` to identify the caller. If the harness does
not export the ID, pass the registered ID with `--native-id ID` on caller-bound commands.

```sh
ck session start
ck msg inbox --include-body
```

Expect `session start` to report your role. If the CLI reports `caller-unidentified` or
`caller-unbound`, check the [caller binding and root](../reference/commands.md#options-and-refusals).
After acting on a message, run `ck msg done ID` with its exact ID. If it needs to stay open,
use `msg retain` to record the owner, reason and next boundary. See the
[message lifecycle](../reference/store.md#message-lifecycle).

## Sync project skills

For an existing checkout, use `ck skills sync --harness codex` or substitute `claude`.
See [skill sync](../reference/commands.md#skills-sync) for upgrades and conflict adoption, and
[individual skill installation](../reference/commands.md#skills-install) for optional skills.

[release]: https://github.com/andornaut/coordination-kit/releases
