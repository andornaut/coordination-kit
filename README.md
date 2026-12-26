# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

Coordination Kit is a CLI that records the messages, decisions, sessions and work of agent
crews across one Git repository or the apps of a shared workspace.

## Choose the kits

| You want                                                         | Install                                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| One project whose agents track work, messages and decisions      | **[Coordination Kit](https://github.com/andornaut/coordination-kit)**                |
| Several projects run together, with their agent sessions in tmux | **Coordination Kit** and [Workspace Kit](https://github.com/andornaut/workspace-kit) |
| Scheduled, checked delivery as well                              | add [Delivery Kit](https://github.com/andornaut/delivery-kit) to either              |

## Get started

<a id="install-and-pin"></a>
<a id="start-an-assigned-task"></a>
<a id="find-work-by-description"></a>
<a id="clean-up-agent-owned-resources"></a>

These steps set up one project. To run several projects together, start with
[Workspace Kit](https://github.com/andornaut/workspace-kit#get-started). To join a workspace that already uses
Coordination Kit, run `crew join` in it.

You need Node 24.24.0 or later, Git, `flock` and `curl`. Run the commands in the project's primary checkout, which
needs a Git remote whose HEAD ref names the default branch. A clone has one; after `git remote add`, run
`git remote set-head origin --auto`.

1. Verify the latest release and install it. Projects without a `package.json` get one, which pins the kit.

   ```sh
   repo=https://github.com/andornaut/coordination-kit
   version=$(curl -fsSLo /dev/null -w '%{url_effective}' "$repo/releases/latest" | sed 's|.*/v||')
   release="$repo/releases/download/v$version"
   (
     set -e
     cd "$(mktemp -d)"
     curl -fsSLO "$release/coordination-kit-$version.tgz" -O "$release/SOURCE_COMMIT" -O "$release/SHA256SUMS"
     sha256sum -c SHA256SUMS
   ) && npm install --save-dev --ignore-scripts "$release/coordination-kit-$version.tgz"
   ```

2. Ignore the state, worktree and package folders, then set the project up. The app takes the checkout
   directory's name as its ID.

   ```sh
   printf '/.*-kit/\n.worktrees/\nnode_modules/\n' >> .gitignore
   npx --no-install coordination-kit init
   ```

3. Commit `coordination-kit.json`, `package.json`, `package-lock.json` and `.gitignore`, then check the setup:

   ```sh
   npx --no-install coordination-kit check
   ```

4. In the agent session that works on the project, run the `crew join` command that `init` printed. A Claude
   session receives wakes once its MCP configuration starts the
   [wake server](docs/reference/messages.md#wake-channel); without it, the session reads its messages with
   `msg inbox`.

[Getting started](docs/guides/getting-started.md) covers an [install on `PATH`](docs/guides/getting-started.md#install-on-path), several crews, shared workspaces and the first work item.

To have an agent do the setup, give it this README. For a workspace whose agents run in tmux sessions, use the
[workspace-kit-setup skill](https://github.com/andornaut/workspace-kit/blob/main/skills/workspace-kit-setup/SKILL.md).

## Safety

- Coordination Kit trusts every caller that can reach the workspace. A shell without an agent
  session acts as the operator, which may act on any record, and any caller can read every
  message. Restrict filesystem access to the state directory and its backups
  ([writer fence](docs/reference/store.md#writer-fence)).
- The state directory, `.coordination-kit/`, stays out of Git: the store refuses to write unless
  Git ignores it. Keep store backups outside the checkout
  ([state](docs/reference/configuration.md#state)).
- Message bodies, and work reasons and references, that match a common secret shape are refused
  ([secret shapes](docs/reference/store.md#message-lifecycle)). The check is a safeguard; do not
  put credentials in messages.

<a id="usage"></a>

## Documentation

| Section                               | Covers                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| [Guides](docs/guides/README.md)       | Getting started, the work-item workflow, operations, AI review and development |
| [Reference](docs/reference/README.md) | Commands, configuration, the store, messages, the registry and work files      |
| [Design](docs/design/README.md)       | The architecture and the rules and rationale of each area                      |

The [model](docs/design/architecture.md#model) defines workspace, app, crew, role, session and lead, and how they
relate. The [documentation map](docs/README.md) adds a reading order and the work records. The
[summaries](https://github.com/andornaut/coordination-kit/blob/main/docs/summaries/README.md)
state by topic what was decided, why, and the known gaps.

<a id="developing"></a>
<a id="source-layout"></a>
<a id="compatibility-and-releases"></a>

## Contribute

Set up a checkout with `npm ci --ignore-scripts && npm run prepare`. The
[development guide](docs/guides/development.md) covers the checks, CI, the source layout and
releases.

## Licence

[MIT](LICENSE).
